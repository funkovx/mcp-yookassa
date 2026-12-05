import base64
import json
import logging
import os
import socket
import ssl
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from urllib.error import URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import UUID

from .catalog import Product


logger = logging.getLogger(__name__)


class IntegrationError(Exception):
    pass


class RequestNotSent(IntegrationError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def request(url, headers, method="GET", body=None, rpc_id=None):
    data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    try:
        with build_opener(NoRedirect()).open(Request(url, data, headers, method=method), timeout=12) as res:
            session = res.headers.get("Mcp-Session-Id")
            if res.status in {202, 204}:
                return {}, session
            if res.headers.get("Content-Type", "").startswith("text/event-stream"):
                for line in res:
                    if line.startswith(b"data:"):
                        value = json.loads(line[5:])
                        if value.get("id") == rpc_id:
                            return value, session
                raise IntegrationError("MCP не вернул ответ")
            return json.loads(res.read(2_000_000)), session
    except (OSError, ValueError) as error:
        logger.warning("Upstream request failed: service=%s method=%s kind=%s status=%s",
                       urlsplit(url).hostname, method, type(error).__name__, getattr(error, "code", None))
        reason = error.reason if isinstance(error, URLError) else None
        if isinstance(reason, (socket.gaierror, ssl.SSLCertVerificationError, ConnectionRefusedError)) or (
            isinstance(reason, TimeoutError) and "handshake operation timed out" in str(reason)
        ):
            raise RequestNotSent("Защищённое соединение установить не удалось") from error
        raise IntegrationError("Сервис не подтвердил операцию") from error


def mcp_connection():
    headers = {
        "Authorization": "Bearer " + os.environ["YOOKASSA_MCP_TOKEN"],
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }
    url = "https://mcp.yookassa.ru/hackathon"

    def rpc(method, params=None, rpc_id=None):
        body = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            body["params"] = params
        if rpc_id is not None:
            body["id"] = rpc_id
        try:
            response, session = request(url, headers, "POST", body, rpc_id)
        except RequestNotSent:
            response, session = request(url, headers, "POST", body, rpc_id)
        if "error" in response:
            logger.warning("MCP RPC rejected: method=%s code=%s", method,
                           response["error"].get("code"))
            raise IntegrationError("Конкурсный MCP вернул ошибку")
        if session:
            headers["Mcp-Session-Id"] = session
        return response.get("result", {})

    init = rpc("initialize", {
        "protocolVersion": "2025-03-26",
        "capabilities": {},
        "clientInfo": {"name": "ReD", "version": "1.0"},
    }, 1)
    if not init.get("protocolVersion"):
        raise IntegrationError("Подключение к MCP не подтверждено")
    headers["MCP-Protocol-Version"] = init["protocolVersion"]
    rpc("notifications/initialized")
    def call(tool, arguments):
        result = rpc("tools/call", {"name": tool, "arguments": arguments}, 2)
        if not result.get("isError"):
            structured = result.get("structuredContent")
            if isinstance(structured, dict):
                return structured
            for item in result.get("content", []):
                if item.get("type") == "text":
                    try:
                        parsed = json.loads(item["text"])
                    except (ValueError, KeyError):
                        continue
                    if isinstance(parsed, dict):
                        return parsed
        logger.warning("MCP tool did not confirm operation: tool=%s isError=%s", tool, bool(result.get("isError")))
        raise IntegrationError("Конкурсный MCP не подтвердил операцию")

    return call


def mcp(tool, arguments):
    return mcp_connection()(tool, arguments)

def amount(kopecks):
    return {"value": f"{Decimal(kopecks) / 100:.2f}", "currency": "RUB"}


def matches_amount(payload, kopecks):
    received = payload.get("amount")
    return (isinstance(received, dict) and received.get("currency") == "RUB"
            and received.get("value") == amount(kopecks)["value"])


def invoice_url(value):
    if not isinstance(value, str):
        return None
    try:
        url = urlsplit(value)
        host = url.hostname or ""
        if (url.scheme == "https" and not url.username and not url.password
                and url.port in (None, 443) and (
                    host in {"yookassa.ru", "yoomoney.ru"}
                    or host.endswith((".yookassa.ru", ".yoomoney.ru"))
                )):
            return value
    except ValueError:
        pass
    return None


def create_invoice(order_id, product: Product, packs, total, call=mcp):
    expiry = datetime.now(timezone.utc) + timedelta(days=1)
    payload = {
        "amount": amount(total),
        "expires_at": expiry.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "cart": [{
            "description": product.name,
            "price": amount(product.pack_price_kopecks),
            "quantity": packs,
        }],
        "description": f"ReD {order_id}",
    }
    receipt_shop = os.environ.get("RED_TEST_RECEIPT_SHOP_ID")
    if receipt_shop and receipt_shop == os.environ.get("YOOKASSA_SHOP_ID"):
        payload["receipt"] = {
            "customer": {"email": "receipt@example.com"},
            "internet": True,
            "tax_system_code": 1,
            "items": [{
                "description": product.name,
                "amount": amount(product.pack_price_kopecks),
                "quantity": packs,
                "vat_code": 1,
                "measure": "piece",
                "payment_subject": "commodity",
                "payment_mode": "full_prepayment",
            }],
        }
    return call("create_invoice", payload)


ORDER_ENTITY = "Document_ЗаказПокупателя"
ORDER_FIELDS = "Ref_Key,Number,Posted,СуммаДокумента,Комментарий,ИдентификаторПлатежа,Запасы"
TEMPLATE_FIELDS = (
    "Организация_Key", "Контрагент_Key", "Договор_Key", "ВалютаДокумента_Key",
    "ВидОперации", "ВидЦен_Key", "НалогообложениеНДС",
    "НДСВключатьВСтоимость",
)


def onec(entity, params=None, method="GET", body=None):
    root = os.environ["ONEC_ODATA_URL"].rstrip("/")
    if not root.endswith("/odata/standard.odata"):
        root += "/odata/standard.odata"
    target = urlsplit(root)
    if target.scheme != "https" or not (target.hostname or "").endswith(".1cfresh.com"):
        raise IntegrationError("Адрес тестовой 1С недоступен")
    raw = os.environ["ONEC_ODATA_USER"] + ":" + os.environ["ONEC_ODATA_PASSWORD"]
    headers = {
        "Authorization": "Basic " + base64.b64encode(raw.encode()).decode(),
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    query = urlencode({"$format": "json", **(params or {})}, quote_via=quote)
    path = quote(entity, safe="()'")
    result, _ = request(f"{root}/{path}?{query}", headers, method, body)
    return result


def order_comment(order_id):
    return f"ReD {order_id}"


def onec_incoming_number(order_id):
    return "RED" + UUID(str(order_id)).hex[:16]


def find_onec_order(order_id):
    result = onec(ORDER_ENTITY, {
        "$filter": f"НомерВходящегоДокумента eq '{onec_incoming_number(order_id)}'",
        "$select": ORDER_FIELDS,
        "$top": 2,
    }).get("value", [])
    if len(result) > 1:
        raise IntegrationError("Найдено несколько заказов 1С")
    if result and result[0].get("Комментарий") != order_comment(order_id):
        raise IntegrationError("Номер заказа 1С связан с другим заказом")
    return result[0] if result else None


def onec_payload(order_id, product: Product, packs, total):
    template_number = os.environ.get("ONEC_TEMPLATE_ORDER", "НФ00-000001").replace("'", "''")
    template = onec(ORDER_ENTITY, {
        "$filter": f"Number eq '{template_number}'",
        "$select": ",".join((*TEMPLATE_FIELDS, "Запасы")),
        "$top": 2,
    }).get("value", [])
    products = onec("Catalog_Номенклатура", {
        "$filter": f"Артикул eq '{product.sku}' and DeletionMark eq false",
        "$select": "Ref_Key",
        "$top": 2,
    }).get("value", [])
    if len(template) != 1 or len(products) != 1 or not template[0].get("Запасы"):
        raise IntegrationError("В 1С не найден шаблон заказа или нужный артикул")
    sample = template[0]["Запасы"][0]
    line_fields = (
        "ТипНоменклатурыЗапас", "Номенклатура_Type", "ЕдиницаИзмерения",
        "ЕдиницаИзмерения_Type", "СтавкаНДС_Key", "СтруктурнаяЕдиницаРезерв_Key",
    )
    line = {field: sample[field] for field in line_fields if field in sample}
    line.update({
        "LineNumber": "1", "Номенклатура": products[0]["Ref_Key"], "Количество": packs,
        "Цена": product.pack_price_kopecks / 100, "Сумма": total / 100, "Всего": total / 100,
    })
    payload = {field: template[0][field] for field in TEMPLATE_FIELDS if field in template[0]}
    payload.update({
        "Date": datetime.now(timezone(timedelta(hours=3))).strftime("%Y-%m-%dT%H:%M:%S"),
        "Posted": False, "Комментарий": order_comment(order_id),
        "НомерВходящегоДокумента": onec_incoming_number(order_id),
        "ИспользоватьТовары": True, "СуммаДокумента": total / 100, "Запасы": [line],
    })
    return payload


def onec_payment(ref, payment_id, order_id):
    resource = f"{ORDER_ENTITY}(guid'{UUID(ref)}')"
    options = {"$select": "Posted,Комментарий,ИдентификаторПлатежа"}
    order = onec(resource, options)
    if order.get("Posted") is not False or order.get("Комментарий") != order_comment(order_id):
        raise IntegrationError("Заказ 1С изменён. Требуется сверка")
    current = order.get("ИдентификаторПлатежа")
    if current and current != payment_id:
        raise IntegrationError("К заказу 1С уже привязан другой платёж")
    if current != payment_id:
        onec(resource, method="PATCH", body={"ИдентификаторПлатежа": payment_id})
        if onec(resource, options).get("ИдентификаторПлатежа") != payment_id:
            raise IntegrationError("1С не подтвердила запись ID платежа")


def onec_start_processing(ref, payment_id, order_id):
    entity = f"{ORDER_ENTITY}(guid'{UUID(ref)}')"
    state_catalog = "Catalog_СостоянияЗаказовПокупателей"
    states = onec(state_catalog, {
        "$filter": "Description eq 'В работе' and DeletionMark eq false",
        "$select": "Ref_Key",
        "$top": 2,
    }).get("value", [])
    if len(states) != 1:
        raise IntegrationError("В 1С не найдено однозначное состояние «В работе»")
    state = states[0]["Ref_Key"]
    fields = {"$select": "Posted,Комментарий,ИдентификаторПлатежа,СостояниеЗаказа"}
    order = onec(entity, fields)
    if (order.get("Posted") is not False or order.get("Комментарий") != order_comment(order_id)
            or order.get("ИдентификаторПлатежа") != payment_id):
        raise IntegrationError("Заказ или платёж в 1С требует сверки")
    if order.get("СостояниеЗаказа") != state:
        onec(entity, method="PATCH", body={
            "СостояниеЗаказа": state,
            "СостояниеЗаказа_Type": f"StandardODATA.{state_catalog}",
        })
        updated = onec(entity, fields)
        if updated.get("СостояниеЗаказа") != state or updated.get("Posted") is not False:
            raise IntegrationError("1С не подтвердила состояние «В работе»")
