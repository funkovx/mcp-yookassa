import os
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import BaseModel

database_path = Path(os.environ.get(
    "DEMO_DB_PATH",
    str(Path(__file__).resolve().parent.parent / "demo.sqlite3"),
))


class DemoOrder(BaseModel):
    mode: Literal["local_simulation"] = "local_simulation"
    id: UUID
    sku: str
    packs: int
    total_kopecks: int
    currency: Literal["RUB"] = "RUB"
    invoice_id: str | None
    payment_id: str | None
    status: Literal["order_created", "awaiting_payment", "payment_confirmed"]


def connect() -> sqlite3.Connection:
    connection = sqlite3.connect(database_path, isolation_level=None)
    connection.row_factory = sqlite3.Row
    connection.execute("""
        CREATE TABLE IF NOT EXISTS demo_orders (
            id TEXT PRIMARY KEY, sku TEXT NOT NULL, packs INTEGER NOT NULL,
            total_kopecks INTEGER NOT NULL, invoice_id TEXT, payment_id TEXT
        )
    """)
    return connection


def read_order(connection: sqlite3.Connection, order_id: UUID) -> DemoOrder:
    row = connection.execute(
        "SELECT * FROM demo_orders WHERE id = ?", (str(order_id),)
    ).fetchone()
    if row is None:
        raise HTTPException(404, "Заказ не найден")

    status = "order_created"
    if row["payment_id"]:
        status = "payment_confirmed"
    elif row["invoice_id"]:
        status = "awaiting_payment"
    return DemoOrder(**dict(row), status=status)


def create_order(order_id: UUID, sku: str, packs: int, total_kopecks: int) -> DemoOrder:
    with closing(connect()) as connection:
        connection.execute(
            """
            INSERT INTO demo_orders (id, sku, packs, total_kopecks)
            VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
            """,
            (str(order_id), sku, packs, total_kopecks),
        )
        order = read_order(connection, order_id)
        if (order.sku, order.packs, order.total_kopecks) != (sku, packs, total_kopecks):
            raise HTTPException(409, "Этот идентификатор уже связан с другой корзиной")
        return order


def issue_invoice(order_id: UUID) -> DemoOrder:
    with closing(connect()) as connection:
        connection.execute(
            "UPDATE demo_orders SET invoice_id = COALESCE(invoice_id, ?) WHERE id = ?",
            (f"demo-inv-{uuid4().hex[:12]}", str(order_id)),
        )
        return read_order(connection, order_id)


def simulate_payment(order_id: UUID) -> DemoOrder:
    with closing(connect()) as connection:
        connection.execute(
            """
            UPDATE demo_orders SET payment_id = COALESCE(payment_id, ?)
            WHERE id = ? AND invoice_id IS NOT NULL
            """,
            (f"demo-pay-{uuid4().hex[:12]}", str(order_id)),
        )
        order = read_order(connection, order_id)
        if order.invoice_id is None:
            raise HTTPException(409, "Сначала выставьте счёт")
        return order
