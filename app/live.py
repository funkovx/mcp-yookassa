import os
from contextlib import closing
from datetime import datetime, timezone
from decimal import Decimal
from hmac import compare_digest
from uuid import UUID

from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from pydantic import BaseModel

from . import integrations as api
from .catalog import ORDER_CATALOG
from .orders import connect

basic = HTTPBasic(auto_error=False, realm="ReD demo")


def authorize_live(request: Request, credentials: HTTPBasicCredentials | None = Depends(basic)):
    require_access(request, credentials, "red", os.environ.get("RED_LIVE_PASSWORD", ""), "ReD demo")


def require_access(request, credentials, username, password, realm):
    if not password or os.environ.get("RED_ENABLE_LIVE") != "1":
        raise HTTPException(404)
    if (credentials is None or not compare_digest(credentials.username, username)
            or not compare_digest(credentials.password.encode(), password.encode())):
        raise HTTPException(401, "Требуется доступ", {"WWW-Authenticate": f'Basic realm="{realm}"'})
    if request.method != "GET" and request.headers.get("Sec-Fetch-Site") in {"cross-site", "same-site"}:
        raise HTTPException(403, "Вызов с другого сайта")


class LiveOrder(BaseModel):
    id: UUID
    sku: str
    packs: int
    total_kopecks: int
    status: str
    onec_number: str | None
    invoice_id: str | None
    invoice_url: str | None
    payment_id: str | None


def live_db():
    db = connect()
    db.execute("""
        CREATE TABLE IF NOT EXISTS live_orders (
            id TEXT PRIMARY KEY, sku TEXT NOT NULL, packs INTEGER NOT NULL,
            total_kopecks INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'new',
            onec_ref TEXT, onec_number TEXT, invoice_id TEXT UNIQUE,
            invoice_url TEXT, payment_id TEXT UNIQUE
        )
    """)
    return db


def read_order(db, order_id):
    order = db.execute("SELECT * FROM live_orders WHERE id = ?", (str(order_id),)).fetchone()
    if order is None:
        raise HTTPException(404, "Заказ не найден")
    return order


def get_order(order_id):
    with closing(live_db()) as db:
        return LiveOrder(**dict(read_order(db, order_id)))


def store_order(order_id, product, packs, total):
    order_id = str(order_id)
    with closing(live_db()) as db:
        db.execute(
            "INSERT INTO live_orders (id, sku, packs, total_kopecks) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
            (order_id, product.sku, packs, total),
        )
        order = read_order(db, order_id)
        if (order["sku"], order["packs"], order["total_kopecks"]) != (product.sku, packs, total):
            raise HTTPException(409, "Идентификатор уже связан с другой корзиной")
        if order["onec_ref"]:
            return LiveOrder(**dict(order))
        try:
            document = api.find_onec_order(order_id)
            if document is None and order["status"] == "new":
                payload = api.onec_payload(order_id, product, packs, total)
                reserved = db.execute(
                    "UPDATE live_orders SET status = 'onec_review' WHERE id = ? AND status = 'new'",
                    (order_id,),
                )
                if reserved.rowcount:
                    api.onec(api.ORDER_ENTITY, method="POST", body=payload)
                    document = api.find_onec_order(order_id)
            if not document:
                raise HTTPException(409, "1С ещё не подтвердила заказ. Повторите проверку той же корзины.")
            lines = document.get("Запасы") or []
            if (document.get("Posted") is not False or len(lines) != 1
                    or lines[0].get("Количество") != packs
                    or Decimal(str(document.get("СуммаДокумента"))) * 100 != total):
                raise HTTPException(409, "Заказ 1С требует сверки")
            db.execute("""
                UPDATE live_orders SET status = 'order_created', onec_ref = ?, onec_number = ?
                WHERE id = ? AND status IN ('new', 'onec_review')
            """, (document["Ref_Key"], document["Number"], order_id))
        except api.IntegrationError as error:
            raise HTTPException(502, str(error)) from error
        return LiveOrder(**dict(read_order(db, order_id)))


def issue_invoice(order_id):
    order_id = str(order_id)
    with closing(live_db()) as db:
        order = read_order(db, order_id)
        if order["invoice_id"]:
            return LiveOrder(**dict(order))
        if order["status"] != "order_created":
            raise HTTPException(409, "Счёт требует сверки. Повторное выставление недоступно.")
        try:
            mcp_call = api.mcp_connection()
        except api.IntegrationError as error:
            raise HTTPException(503, "Соединение с ЮKassa недоступно. Попробуйте позже.") from error
        reserved = db.execute("""
            UPDATE live_orders SET status = 'invoice_review' WHERE id = ? AND status = 'order_created'
        """, (order_id,))
        if not reserved.rowcount:
            raise HTTPException(409, "Счёт требует сверки. Повторное выставление недоступно.")
        try:
            invoice = api.create_invoice(order_id, ORDER_CATALOG[order["sku"]], order["packs"], order["total_kopecks"], call=mcp_call)
        except api.RequestNotSent as error:
            db.execute("UPDATE live_orders SET status = 'order_created' WHERE id = ?", (order_id,))
            raise HTTPException(503, "Соединение с ЮKassa прервалось до отправки. Попробуйте позже.") from error
        except api.IntegrationError as error:
            raise HTTPException(502, "ЮKassa не подтвердила создание счёта. Нужна сверка.") from error
        if not invoice.get("id") or not api.matches_amount(invoice, order["total_kopecks"]):
            raise HTTPException(502, "ЮKassa вернула неожиданный счёт. Нужна сверка.")
        link = api.invoice_url(invoice.get("url"))
        db.execute("""
            UPDATE live_orders SET invoice_id = ?, invoice_url = ?, status = 'awaiting_payment' WHERE id = ?
        """, (invoice["id"], link, order_id))
        return LiveOrder(**dict(read_order(db, order_id)))


def check_payment(order_id):
    order_id = str(order_id)
    with closing(live_db()) as db:
        order = read_order(db, order_id)
        if not order["invoice_id"]:
            raise HTTPException(409, "Сначала выставьте счёт")
        if order["status"] == "payment_confirmed":
            return LiveOrder(**dict(order))
        try:
            payment_id = order["payment_id"]
            if not payment_id:
                mcp_call = api.mcp_connection()
                invoice = mcp_call("get_invoice", {"id": order["invoice_id"]})
                if invoice.get("id") != order["invoice_id"] or not api.matches_amount(invoice, order["total_kopecks"]):
                    raise HTTPException(409, "Счёт требует сверки")
                details = invoice.get("payment_details") or {}
                payment_id = details.get("id")
                if not payment_id:
                    if invoice.get("status") in {"expired", "canceled"}:
                        db.execute("UPDATE live_orders SET status = 'invoice_expired' WHERE id = ?", (order_id,))
                        return LiveOrder(**dict(read_order(db, order_id)))
                    return LiveOrder(**dict(order))
                payment = mcp_call("get_payment", {"id": payment_id})
                recipient = payment.get("recipient") or {}
                if (payment.get("id") != payment_id
                        or not api.matches_amount(payment, order["total_kopecks"])
                        or payment.get("test") is not True
                        or (recipient.get("account_id") is not None
                            and str(recipient["account_id"]) != os.environ["YOOKASSA_SHOP_ID"])):
                    raise HTTPException(409, "Платёж требует сверки")
                if payment.get("status") != "succeeded" or not payment.get("paid"):
                    return LiveOrder(**dict(order))
                db.execute("""
                    UPDATE live_orders SET payment_id = ?, status = 'payment_sync' WHERE id = ? AND payment_id IS NULL
                """, (payment_id, order_id))
                if read_order(db, order_id)["payment_id"] != payment_id:
                    raise HTTPException(409, "К заказу уже привязан другой платёж")

        except api.IntegrationError as error:
            raise HTTPException(503, "ЮKassa сейчас не ответила. Последний статус сохранён.") from error

        try:
            api.onec_payment(order["onec_ref"], payment_id, order_id)
        except api.IntegrationError as error:
            raise HTTPException(503, "Оплата проверена. Запись в 1С ещё не подтверждена.") from error
        db.execute("UPDATE live_orders SET status = 'payment_confirmed' WHERE id = ?", (order_id,))
        return LiveOrder(**dict(read_order(db, order_id)))


def charge_ai_attempt():
    day = datetime.now(timezone.utc).date().isoformat()
    with closing(connect()) as db:
        db.execute("CREATE TABLE IF NOT EXISTS ai_attempts (day TEXT PRIMARY KEY, count INTEGER NOT NULL)")
        reservation = db.execute("""
            INSERT INTO ai_attempts (day, count) VALUES (?, 1)
            ON CONFLICT(day) DO UPDATE SET count = count + 1 WHERE count < 1000
        """, (day,))
        return bool(reservation.rowcount)
