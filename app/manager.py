import os
from contextlib import closing
from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPBasicCredentials
from pydantic import BaseModel

from . import integrations, live
from .catalog import ORDER_CATALOG


def authorize(request: Request, credentials: HTTPBasicCredentials | None = Depends(live.basic)):
    live.require_access(request, credentials, "manager", os.environ.get("RED_MANAGER_PASSWORD", ""), "ReD manager")


class Decision(BaseModel):
    action: Literal["process", "cancel", "receipt_noted"]


def database():
    db = live.live_db()
    db.execute("""
        CREATE TABLE IF NOT EXISTS manager_actions (
            order_id TEXT PRIMARY KEY, processed_at TEXT, receipt_noted_at TEXT
        )
    """)
    return db


def list_orders():
    with closing(database()) as db:
        return [
            dict(row) | {
                "product_name": ORDER_CATALOG[row["sku"]].name,
                "invoice_url": integrations.invoice_url(row["invoice_url"]),
            }
            for row in db.execute("""
                SELECT l.id, l.sku, l.packs, l.total_kopecks, l.status, l.onec_number,
                    l.invoice_id, l.invoice_url, l.payment_id, m.processed_at, m.receipt_noted_at
                FROM live_orders l LEFT JOIN manager_actions m ON m.order_id = l.id
                ORDER BY l.rowid DESC LIMIT 50
            """)
        ]


def record(order_id: UUID, decision: Decision):
    key = str(order_id)
    with closing(database()) as db:
        order = live.read_order(db, key)
        if decision.action == "cancel":
            result = db.execute("""
                UPDATE live_orders SET status = 'cancelled'
                WHERE id = ? AND status IN ('new', 'order_created') AND invoice_id IS NULL
            """, (key,))
            if not result.rowcount and order["status"] != "cancelled":
                raise HTTPException(409, "Для отмены счёта или платежа откройте кабинет ЮKassa")
            return

        if order["status"] != "payment_confirmed":
            raise HTTPException(409, "Сначала проверьте оплату через ЮKassa")

        stamp = datetime.now(timezone.utc).isoformat()
        if decision.action == "process":
            try:
                integrations.onec_start_processing(order["onec_ref"], order["payment_id"], key)
            except integrations.IntegrationError as error:
                raise HTTPException(502, str(error)) from error
            db.execute("""
                INSERT INTO manager_actions (order_id, processed_at) VALUES (?, ?)
                ON CONFLICT (order_id) DO UPDATE SET processed_at = COALESCE(processed_at, excluded.processed_at)
            """, (key, stamp))
        else:
            db.execute("""
                INSERT INTO manager_actions (order_id, receipt_noted_at) VALUES (?, ?)
                ON CONFLICT (order_id) DO UPDATE SET receipt_noted_at = COALESCE(receipt_noted_at, excluded.receipt_noted_at)
            """, (key, stamp))
