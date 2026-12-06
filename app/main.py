import os
from decimal import ROUND_CEILING, Decimal
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field

from . import live, manager
from .catalog import CATALOG, SUPPLIES, Product
from .orders import DemoOrder, create_order, issue_invoice, simulate_payment
from .shop import AreaM2, ChatReply, ChatRequest, ReservePercent, chat, deepseek_enabled

app = FastAPI(title="PayRescue AI")
web_dir = Path(__file__).with_name("web")
app.mount("/assets", StaticFiles(directory=web_dir), name="assets")


@app.get("/calculator", include_in_schema=False)
def demo_page() -> FileResponse:
    return FileResponse(web_dir / "index.html")


@app.get("/", include_in_schema=False)
@app.get("/shop", include_in_schema=False)
@app.get("/cart", include_in_schema=False)
def shop_page() -> FileResponse:
    return FileResponse(web_dir / "shop.html", headers={"Cache-Control": "no-cache"})


def public_ai_enabled() -> bool:
    enabled_for_site = os.environ.get("RED_PUBLIC_STAND") != "1" or os.environ.get("RED_PUBLIC_AI") == "1"
    return enabled_for_site and deepseek_enabled()


@app.post("/shop/chat")
def shop_chat(request: ChatRequest) -> ChatReply:
    return chat(request.model_copy(update={"mode": "ai" if public_ai_enabled() else "local"}))


@app.get("/shop/chat/config")
def shop_chat_config() -> dict[str, bool]:
    return {"ai_enabled": public_ai_enabled()}


class QuoteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sku: Annotated[str, Field(min_length=1, max_length=64)]
    area_m2: AreaM2
    reserve_percent: ReservePercent


class PackQuoteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sku: Annotated[str, Field(min_length=1, max_length=64)]
    packs: Annotated[int, Field(strict=True, ge=1, le=1000)]


class QuoteLine(BaseModel):
    product: Product
    required_packs: int
    coverage_m2: Decimal | None
    total_kopecks: int
    status: Literal["available", "insufficient_stock"]


class QuoteResponse(BaseModel):
    source: Literal["demo_catalog"] = "demo_catalog"
    currency: Literal["RUB"] = "RUB"
    target_area_m2: Decimal | None
    requested: QuoteLine
    alternatives: list[QuoteLine]


def pack_line(product: Product, packs: int) -> QuoteLine:
    return QuoteLine(
        product=product,
        required_packs=packs,
        coverage_m2=product.pack_area_m2 * packs if product.pack_area_m2 is not None else None,
        total_kopecks=product.pack_price_kopecks * packs,
        status="available" if packs <= product.stock_packs else "insufficient_stock",
    )


def calculate_line(product: Product, target_area: Decimal) -> QuoteLine:
    pack_area = product.pack_area_m2
    if pack_area is None:
        raise ValueError("An area quote requires a product with coverage per pack")
    packs = int((target_area / pack_area).to_integral_value(rounding=ROUND_CEILING))
    return pack_line(product, packs)


@app.get("/catalog")
def read_catalog() -> list[Product]:
    return list(CATALOG.values())


@app.get("/shop/catalog")
def read_shop_catalog() -> list[Product]:
    return [*CATALOG.values(), *SUPPLIES.values()]


@app.post("/quotes")
def create_quote(request: QuoteRequest | PackQuoteRequest) -> QuoteResponse:
    if isinstance(request, PackQuoteRequest):
        product = SUPPLIES.get(request.sku)
        if product is None:
            raise HTTPException(404, "Артикул для покупки по упаковкам не найден")
        return QuoteResponse(target_area_m2=None, requested=pack_line(product, request.packs), alternatives=[])

    product = CATALOG.get(request.sku)
    if product is None:
        raise HTTPException(status_code=404, detail="Артикул не найден в каталоге")

    target_area = request.area_m2 * (1 + request.reserve_percent / 100)
    requested = calculate_line(product, target_area)
    alternatives = []
    if requested.status == "insufficient_stock":
        for candidate in CATALOG.values():
            if candidate.sku == product.sku or candidate.use_case != product.use_case:
                continue
            line = calculate_line(candidate, target_area)
            if line.status == "available":
                alternatives.append(line)

    return QuoteResponse(target_area_m2=target_area, requested=requested, alternatives=alternatives)


@app.put("/demo/orders/{order_id}")
def save_demo_order(order_id: UUID, request: QuoteRequest | PackQuoteRequest) -> DemoOrder:
    line = create_quote(request).requested
    if line.status != "available":
        raise HTTPException(409, "Для этой корзины недостаточно товара")
    return create_order(order_id, line.product.sku, line.required_packs, line.total_kopecks)


@app.post("/demo/orders/{order_id}/invoice")
def issue_demo_invoice(order_id: UUID) -> DemoOrder:
    return issue_invoice(order_id)


@app.post("/demo/orders/{order_id}/simulate-payment")
def pay_demo_invoice(order_id: UUID) -> DemoOrder:
    return simulate_payment(order_id)

live_router = APIRouter(
    prefix="/live", dependencies=[Depends(live.authorize_live)], include_in_schema=False,
)


@live_router.get("/")
@live_router.get("/cart")
def live_page() -> FileResponse:
    return FileResponse(web_dir / "shop.html", headers={"Cache-Control": "no-store"})


@live_router.get("/chat/config")
def live_chat_config() -> dict[str, bool]:
    return {"ai_enabled": deepseek_enabled()}


@live_router.post("/chat")
def live_chat(request: ChatRequest) -> ChatReply:
    return chat(request.model_copy(update={"mode": "ai" if deepseek_enabled() else "local"}))


@live_router.put("/orders/{order_id}")
def save_live_order(order_id: UUID, request: QuoteRequest) -> live.LiveOrder:
    line = create_quote(request).requested
    if line.status != "available":
        raise HTTPException(409, "Для этой корзины недостаточно товара")
    return live.store_order(order_id, line.product, line.required_packs, line.total_kopecks)


@live_router.get("/orders/{order_id}")
def read_live_order(order_id: UUID) -> live.LiveOrder:
    return live.get_order(order_id)


@live_router.post("/orders/{order_id}/invoice")
def issue_live_invoice(order_id: UUID) -> live.LiveOrder:
    return live.issue_invoice(order_id)


@live_router.post("/orders/{order_id}/check")
def check_live_payment(order_id: UUID) -> live.LiveOrder:
    return live.check_payment(order_id)


app.include_router(live_router)

manager_router = APIRouter(
    prefix="/manager", dependencies=[Depends(manager.authorize)], include_in_schema=False,
)


@manager_router.get("/")
def manager_page() -> FileResponse:
    return FileResponse(web_dir / "manager.html", headers={"Cache-Control": "no-store"})


@manager_router.get("/orders")
def manager_orders():
    return manager.list_orders()


@manager_router.post("/orders/{order_id}/check")
def manager_check(order_id: UUID) -> live.LiveOrder:
    return live.check_payment(order_id)


@manager_router.post("/orders/{order_id}/decision", status_code=204)
def manager_decision(order_id: UUID, decision: manager.Decision):
    manager.record(order_id, decision)


app.include_router(manager_router)
