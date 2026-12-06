from dataclasses import dataclass
from decimal import Decimal


@dataclass(frozen=True)
class Product:
    sku: str
    name: str
    use_case: str
    pack_area_m2: Decimal
    pack_price_kopecks: int
    stock_packs: int


# Фиктивные товары для локального прогона без доступа к 1С.
CATALOG = {
    product.sku: product
    for product in (
        Product("TILE-GRAY", "Серая противоскользящая плитка", "wet_floor",
                Decimal("1.44"), 175_000, 12),
        Product("TILE-PORCELAIN", "Серый керамогранит", "wet_floor",
                Decimal("1.20"), 146_000, 24),
        Product("TILE-WALL", "Белая настенная плитка", "wall",
                Decimal("1.50"), 125_000, 40),
    )
}

# Песочная плитка нужна для сохранённых заказов и ранее рассчитанных корзин.
ORDER_CATALOG = {
    **CATALOG,
    "TILE-SAND": Product("TILE-SAND", "Песочная противоскользящая плитка", "wet_floor",
                         Decimal("1.20"), 146_000, 24),
}
