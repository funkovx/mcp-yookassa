const byId = (id) => document.getElementById(id);
const money = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB", minimumFractionDigits: 0 });
const decimal = new Intl.NumberFormat("ru-RU");
const plurals = new Intl.PluralRules("ru-RU");
const feedback = byId("shop-feedback");
const helper = byId("shop-help");
const basket = byId("shop-basket");
const catalog = byId("shop-catalog");
const log = byId("shop-messages");
const historyPanel = log.parentElement;
const send = byId("shop-chat").querySelector("button");
const aiMode = byId("shop-ai");
const live = location.pathname.startsWith("/live/");
const shopUrl = live ? "/live/" : "/";
const cartUrl = live ? "/live/cart" : "/cart";
const ordersPath = live ? "/live/orders" : "/demo/orders";
const chatPath = live ? "/live/chat" : "/shop/chat";
const cartKey = live ? "red-live-cart" : "red-demo-cart";
let draft = {};
let currentQuote = null;
let quoteId = null;
let order = null;
let liveOrderId = null;
let pending = false;

function showPage(moveFocus = false) {
  const isCart = location.pathname === cartUrl;
  basket.hidden = !isCart;
  byId("shop-catalog-page").hidden = isCart;
  byId("shop-cart-open").setAttribute("aria-current", isCart ? "page" : "false");
  document.title = isCart ? "Корзина · ReD" : "Стройматериалы · ReD";
  if (moveFocus) {
    byId(isCart ? "shop-basket-title" : "catalog-title").focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

function navigateShop(path) {
  if (location.pathname !== path) window.history.pushState(null, "", path);
  if (helper.open) helper.close();
  if (path === shopUrl) renderCatalog();
  showPage(true);
}

for (const link of document.querySelectorAll("[data-shop-page]")) {
  const path = link.dataset.shopPage === "cart" ? cartUrl : shopUrl;
  link.href = path;
  link.addEventListener("click", (event) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigateShop(path);
  });
}
window.addEventListener("popstate", () => {
  if (helper.open) helper.close();
  if (location.pathname !== cartUrl) renderCatalog();
  showPage(true);
});

function saveCart() {
  try {
    sessionStorage.setItem(cartKey, JSON.stringify({
      draft, quote: currentQuote, quoteId, liveOrderId, order: live ? null : order,
    }));
  } catch {
    // The running storefront remains usable when storage is disabled.
  }
}

function restoreCart() {
  let saved;
  try {
    saved = JSON.parse(sessionStorage.getItem(cartKey));
    if (live) liveOrderId = saved?.liveOrderId || sessionStorage.getItem("red-live-order");
  } catch {
    return;
  }
  if (!saved) return;
  draft = saved.draft || {};
  if (saved.quote?.requested && Array.isArray(saved.quote.alternatives)) {
    showQuote(saved.quote, saved.quoteId || null);
  }
  if (!live && saved.order) updateOrder(saved.order);
}

async function request(path, method = "GET", data) {
  const options = { method };
  if (data !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(data);
  }
  const response = await fetch(path, options).catch(() => {
    throw new Error("Не удалось связаться с магазином. Попробуйте ещё раз.");
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(typeof body.detail === "string" ? body.detail : "Не удалось выполнить действие.");
  }
  return response.json();
}

function element(tag, text, className = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, action) {
  const node = element("button", label, "secondary");
  node.type = "button";
  node.disabled = pending;
  node.addEventListener("click", action);
  return node;
}

function message(text, isBuyer = false) {
  log.append(element("p", text, isBuyer ? "buyer" : ""));
  historyPanel.scrollTop = historyPanel.scrollHeight;
}

function setBusy(value) {
  pending = value;
  const fixed = [send, byId("shop-save"), byId("shop-invoice"), byId("shop-payment"), byId("shop-remove"), byId("shop-packs")];
  const dynamic = document.querySelectorAll("#shop-catalog button, #shop-alternatives button");
  for (const control of [...fixed, ...dynamic]) control.disabled = value;
  const packs = Number(byId("shop-packs").value);
  byId("shop-quantity-down").disabled = value || packs <= 1;
  byId("shop-quantity-up").disabled = value || packs >= 1000;
}

async function action(work, status = feedback) {
  if (pending) return;
  setBusy(true);
  status.textContent = "Обновляем…";
  try {
    await work();
    status.textContent = "";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    setBusy(false);
  }
}

function cartName(product) {
  return productCards[product.sku]?.title ?? product.name;
}

function packageCount(count) {
  return `${count} ${{one: "упаковки", few: "упаковок", many: "упаковок"}[plurals.select(count)]}`;
}

function updateCartSummary() {
  const line = currentQuote?.requested;
  const summaryLine = line || order;
  const isShortage = line?.status === "insufficient_stock";
  const quoteTitle = line?.product.pack_area_m2 === null ? "Расчёт товара" : "Расчёт плитки";
  byId("shop-basket-title").textContent = isShortage && !order ? quoteTitle : "Корзина";
  byId("shop-cart-total-title").textContent = isShortage ? "Справочная сумма" : "Итого";
  byId("shop-basket-empty").hidden = Boolean(summaryLine);
  byId("shop-cart-summary").hidden = !summaryLine;
  byId("shop-cart-warning").hidden = !isShortage;
  byId("shop-save").hidden = !quoteId;
  if (!summaryLine) return;
  byId("shop-cart-summary-count").textContent = `${line ? line.required_packs : order.packs} уп.`;
  byId("shop-cart-total-price").textContent = money.format(summaryLine.total_kopecks / 100);
}

function showQuote(quote, id = quote.requested.status === "available" ? crypto.randomUUID() : null) {
  const line = quote.requested;
  const canSave = line.status === "available";
  const stats = element("dl", "", "shop-cart-stats");
  stats.append(
    element("dt", "Нужно"), element("dd", `${line.required_packs} уп.`),
    element("dt", "В наличии"), element("dd", `${line.product.stock_packs} уп.`),
    element("dt", canSave ? "Расчётная сумма" : "Цена за нужное количество"),
    element("dd", money.format(line.total_kopecks / 100)),
  );
  const card = productCards[line.product.sku] || {};
  let size = card.size;
  if (line.product.pack_area_m2 !== null) {
    const area = `${decimal.format(draft.area_m2)} м²`;
    const reserve = Number(draft.reserve_percent);
    size = reserve ? `${area} + ${reserve}% запаса` : area;
  }
  const details = byId("shop-quote-details");
  details.replaceChildren(
    element("p", `Арт. ${line.product.sku}`, "shop-cart-article"),
    element("h3", cartName(line.product)),
    element("p", size, "shop-cart-meta"),
    stats,
  );
  byId("shop-cart-image").replaceChildren(productPhoto(card));
  if (!canSave) {
    const shortage = line.required_packs - line.product.stock_packs;
    details.append(element("p", `Не хватает ${packageCount(shortage)}`, "shop-shortage"));
  }
  byId("shop-find-alternative").hidden = quote.alternatives.length === 0;
  byId("shop-packs").value = line.required_packs;
  byId("shop-quantity-down").disabled = pending || line.required_packs <= 1;
  byId("shop-quantity-up").disabled = pending || line.required_packs >= 1000;
  byId("shop-alternatives").replaceChildren(...quote.alternatives.map((alternative) => {
    const card = element("article", "");
    card.append(
      element("h3", cartName(alternative.product)),
      element("p", `${alternative.required_packs} из ${alternative.product.stock_packs} уп. в наличии · ${money.format(alternative.total_kopecks / 100)}`, "shop-cart-meta"),
      button("Заменить плитку", () => setCartDraft({ ...draft, sku: alternative.product.sku })),
    );
    return card;
  }));
  if (!canSave && quote.alternatives.length === 0) {
    byId("shop-alternatives").replaceChildren(element("p", "Подходящей замены в каталоге нет."));
  }
  currentQuote = quote;
  quoteId = canSave ? id : null;
  byId("shop-quote").hidden = false;
  byId("shop-quote-link").textContent = canSave ? "К корзине" : "Посмотреть расчёт";
  byId("shop-quote-link").hidden = false;
  updateCartSummary();
  saveCart();
}

function clearQuote() {
  currentQuote = null;
  quoteId = null;
  byId("shop-quote").hidden = true;
  byId("shop-quote-link").hidden = true;
  updateCartSummary();
  saveCart();
}

async function sendChat(text, { mode, onReply }) {
  await action(async () => {
    helper.setAttribute("data-conversation", "");
    byId("shop-chat-tools").hidden = aiMode.disabled;
    message(text, true);
    const chatDraft = draft.packs === undefined ? draft : {};
    const reply = await request(chatPath, "POST", { message: text, draft: chatDraft, mode });
    onReply();
    const changed = ["sku", "area_m2", "reserve_percent"].some(
      (field) => (reply.draft[field] ?? null) !== (chatDraft[field] ?? null),
    );
    message(reply.message);
    if (!changed && !reply.ready_to_quote) return;
    draft = reply.draft;
    clearQuote();
    if (reply.ready_to_quote) {
      const quote = await request("/quotes", "POST", draft);
      showQuote(quote);
      const line = quote.requested;
      if (line.status === "insufficient_stock") {
        message(`${cartName(line.product)} · нужно ${line.required_packs} уп., в наличии ${line.product.stock_packs} уп. `
          + (quote.alternatives.length ? "Доступные замены есть в расчёте." : "Замены на эту площадь сейчас нет."));
      }
    }
  }, byId("shop-chat-feedback"));
}

function updateOrder(result) {
  order = result;
  const paymentUrl = live && result.status === "awaiting_payment" && result.invoice_url;
  byId("shop-order").hidden = false;
  byId("shop-order-summary").textContent =
    `${result.packs} уп. · ${money.format(result.total_kopecks / 100)}`;
  const statusText = {
    order_created: "Заказ оформлен. Можно перейти к оплате.",
    awaiting_payment: live
      ? paymentUrl
        ? "Оплатите тестовый счёт на странице ЮKassa. Затем вернитесь сюда и проверьте статус."
        : "ЮKassa зарегистрировала счёт, но ссылка на оплату недоступна."
      : "Демонстрационный счёт готов. Нажмите «Имитировать оплату», чтобы завершить сценарий.",
    payment_confirmed: live ? "Оплата подтверждена." : "Демонстрационная оплата завершена.",
    payment_sync: "ЮKassa подтвердила оплату. Обновляем заказ.",
    invoice_review: "Нужна сверка счёта в ЮKassa.",
    invoice_expired: "Срок действия счёта истёк.",
    onec_review: "Оформление заказа ещё не подтверждено.",
    new: "Заказ оформляется.",
    cancelled: "Заказ отменён на витрине.",
  };
  byId("shop-order-state").textContent = statusText[result.status];
  const paymentLink = byId("shop-payment-link");
  paymentLink.hidden = !paymentUrl;
  if (paymentUrl) paymentLink.href = paymentUrl;
  else paymentLink.removeAttribute("href");
  if (live) liveOrderId = result.id;
  const invoiceButton = byId("shop-invoice");
  invoiceButton.textContent = live ? "Подготовить оплату" : "Подготовить демооплату";
  invoiceButton.hidden = result.status !== "order_created";
  const paymentButton = byId("shop-payment");
  paymentButton.textContent = live ? "Обновить статус" : "Имитировать оплату";
  paymentButton.classList.toggle("secondary", live);
  paymentButton.hidden = !["awaiting_payment", "payment_sync"].includes(result.status);
  updateCartSummary();
  saveCart();
}

byId("shop-chat").addEventListener("submit", (event) => {
  event.preventDefault();
  const field = byId("shop-input");
  const original = field.value;
  const text = original.trim();
  if (!text || pending) return;
  sendChat(text, {
    mode: aiMode.checked && !aiMode.disabled ? "ai" : "local",
    onReply: () => {
      if (field.value === original) field.value = "";
    },
  });
});
byId("shop-find-alternative").addEventListener("click", () => byId("shop-alternatives").querySelector("button")?.focus());
byId("shop-remove").addEventListener("click", () => {
  if (pending) return;
  draft = {};
  clearQuote();
  byId("shop-basket-title").focus();
});
byId("shop-save").addEventListener("click", () => action(async () => {
  if (!quoteId) return;
  const result = await request(`${ordersPath}/${quoteId}`, "PUT", draft);
  quoteId = null;
  updateOrder(result);
  if (result.status === "order_created") {
    updateOrder(await request(`${ordersPath}/${result.id}/invoice`, "POST"));
  }
}));
byId("shop-invoice").addEventListener("click", () => action(async () => {
  updateOrder(await request(`${ordersPath}/${order.id}/invoice`, "POST"));
}));
function refreshPayment() {
  return action(async () => {
    updateOrder(await request(`${ordersPath}/${order.id}/${live ? "check" : "simulate-payment"}`, "POST"));
  });
}

byId("shop-payment").addEventListener("click", refreshPayment);
let awaitingCheckoutReturn = false;
byId("shop-payment-link").addEventListener("click", () => {
  awaitingCheckoutReturn = true;
});
window.addEventListener("focus", () => {
  if (!awaitingCheckoutReturn || pending || order?.status !== "awaiting_payment") return;
  awaitingCheckoutReturn = false;
  refreshPayment();
});

function setCartDraft(nextDraft) {
  return action(async () => {
    const quote = await request("/quotes", "POST", nextDraft);
    draft = nextDraft;
    showQuote(quote);
  });
}

function quoteForQuantity(product, packs) {
  if (product.pack_area_m2 === null) return { sku: product.sku, packs };
  return {
    sku: product.sku,
    area_m2: (Number(product.pack_area_m2) * packs).toFixed(2),
    reserve_percent: 0,
  };
}

function addProduct(product) {
  const count = currentQuote?.requested.product.sku === product.sku ? currentQuote.requested.required_packs + 1 : 1;
  navigateShop(cartUrl);
  return setCartDraft(quoteForQuantity(product, count));
}

function changeQuantity(packs) {
  const line = currentQuote?.requested;
  if (!line || packs === line.required_packs || pending) return;
  if (!Number.isInteger(packs) || packs < 1 || packs > 1000) {
    packsInput.value = line.required_packs;
    feedback.textContent = "Введите количество от 1 до 1000 упаковок.";
    return;
  }
  return setCartDraft(quoteForQuantity(line.product, packs)).finally(() => {
    packsInput.value = currentQuote.requested.required_packs;
  });
}

const packsInput = byId("shop-packs");
byId("shop-quantity").addEventListener("submit", (event) => {
  event.preventDefault();
  changeQuantity(packsInput.valueAsNumber);
});
packsInput.addEventListener("change", () => changeQuantity(packsInput.valueAsNumber));
byId("shop-quantity-down").addEventListener("click", () => changeQuantity(packsInput.valueAsNumber - 1));
byId("shop-quantity-up").addEventListener("click", () => changeQuantity(packsInput.valueAsNumber + 1));

async function loadChatConfig() {
  try {
    const config = await request(`${chatPath}/config`);
    if (config.ai_enabled) {
      aiMode.disabled = false;
      aiMode.checked = !live;
      byId("shop-chat-tools").hidden = !helper.hasAttribute("data-conversation");
    }
  } catch {
    aiMode.disabled = true;
  }
}

const helpTriggers = document.querySelectorAll(".shop-help-trigger");
let helpOpener;
for (const trigger of helpTriggers) {
  trigger.addEventListener("click", () => {
    if (helper.open) {
      helper.close();
      return;
    }
    helpOpener = trigger;
    helper.show();
    for (const control of helpTriggers) control.setAttribute("aria-expanded", "true");
    byId("shop-input").focus({ preventScroll: true });
    historyPanel.scrollTop = historyPanel.scrollHeight;
  });
}
helper.addEventListener("close", () => {
  for (const control of helpTriggers) control.setAttribute("aria-expanded", "false");
  if (helper.contains(document.activeElement) || document.activeElement === document.body) {
    helpOpener?.focus();
  }
});
helper.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    helper.close();
    helpOpener?.focus();
  }
});
const categoryGroups = [
  ["Строительство", ["Кирпич и блоки", "Утеплители", "Пиломатериалы", "Кровля и фасад", "Сухие смеси", "Гидроизоляция"]],
  ["Отделка", ["Плитка", "Краски и грунтовки", "Напольные покрытия", "Листовые материалы"]],
  ["Монтаж и оснащение", ["Крепёж", "Электрика", "Инструменты", "Вентиляция", "Сантехника"]],
];
const desktopCategories = [
  ["Плитка"], ["Сухие смеси"], ["Утеплители"], ["Краски и грунтовки", "Краски"],
  ["Крепёж"], ["Инструменты"], ["Сантехника"], ["Электрика"],
];
const samples = [
  { title: "Гипсовая штукатурка", mobileTitle: "Штукатурка", category: "Сухие смеси", caption: "Сухие смеси",
    pack_price_kopecks: 59000, unit: "мешок", size: "30 кг", stock_packs: 38, stockUnit: "мешков", image: "plaster" },
  { title: "Минеральная вата", category: "Утеплители", caption: "Теплоизоляция",
    pack_price_kopecks: 129000, unit: "уп.", size: "50 мм", stock_packs: 16, stockUnit: "уп.", image: "wool" },
  { title: "Краска для стен", category: "Краски и грунтовки", caption: "Краски",
    pack_price_kopecks: 149000, unit: "ведро", size: "5 л", stock_packs: 18, stockUnit: "вёдер", photo: "paint" },
  { title: "Саморезы по дереву", category: "Крепёж", caption: "Крепёж",
    pack_price_kopecks: 29000, unit: "уп.", size: "4 × 50 мм · 100 шт.", stock_packs: 42, stockUnit: "уп.", photo: "screws" },
  { title: "Дрель-шуруповёрт", category: "Инструменты", caption: "Инструменты",
    pack_price_kopecks: 539000, unit: "шт.", size: "18 В", stock_packs: 7, stockUnit: "шт.", photo: "drill" },
  { title: "Смеситель для кухни", category: "Сантехника", caption: "Сантехника",
    pack_price_kopecks: 279000, unit: "шт.", size: "хром", stock_packs: 12, stockUnit: "шт.", photo: "faucet" },
  { title: "Розетка с заземлением", category: "Электрика", caption: "Электрика",
    pack_price_kopecks: 39000, unit: "шт.", size: "16 А", stock_packs: 30, stockUnit: "шт.", photo: "socket" },
  { title: "Кирпич керамический", category: "Кирпич и блоки", caption: "Кирпич и блоки",
    pack_price_kopecks: 4900, unit: "шт.", size: "250 × 120 × 65 мм", stock_packs: 240, stockUnit: "шт.", photo: "brick" },
  { title: "Цемент М500", category: "Сухие смеси", caption: "Сухие смеси",
    pack_price_kopecks: 52000, unit: "мешок", size: "25 кг", stock_packs: 32, stockUnit: "мешка", photo: "cement" },
];
const productCards = {
  "TILE-GRAY": { title: "Серая плитка", image: "tile" },
  "TILE-SAND": { title: "Песочная плитка", photo: "sand-tile" },
  "TILE-WALL": { title: "Белая плитка", photo: "white-tile" },
  "TILE-GROUT": { category: "Сухие смеси", caption: "Сухие смеси · для швов", size: "2 кг", productPhoto: "tile-grout.jpg" },
  "TILE-ADHESIVE": { category: "Сухие смеси", caption: "Сухие смеси · для укладки", unit: "мешок", stockUnit: "мешка",
    size: "25 кг", productPhoto: "tile-adhesive.jpg" },
};
const filterForm = byId("shop-filter-form");
const sectionsDialog = byId("shop-sections");
let applied = new FormData(filterForm);
let category = "";
let sort = "default";
let storefrontProducts = [];
const searchInput = byId("shop-search-input");

function normalizeSearch(text) {
  return text.toLocaleLowerCase("ru-RU").replaceAll("ё", "е");
}

function categoryButton(value, label = value) {
  const control = element("button", label);
  control.type = "button";
  control.dataset.category = value;
  return control;
}

for (const [value, label] of desktopCategories) {
  byId("shop-category-links").append(categoryButton(value, label));
}
for (const [heading, categories] of categoryGroups) {
  const menu = element("section", "", "shop-category-group");
  const filters = element("section", "", "shop-category-group");
  menu.append(element("h3", heading));
  filters.append(element("h3", heading));
  for (const value of categories) {
    menu.append(categoryButton(value));
    const label = element("label", "");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.name = "category";
    input.value = value;
    label.append(input, value);
    filters.append(label);
  }
  byId("shop-section-groups").append(menu);
  byId("shop-filter-groups").append(filters);
}

const categoryButtons = document.querySelectorAll("[data-category]");
for (const control of categoryButtons) {
  control.addEventListener("click", () => {
    category = control.dataset.category;
    for (const checkbox of filterForm.querySelectorAll('[name="category"]')) {
      checkbox.checked = checkbox.value === category;
    }
    applied = new FormData(filterForm);
    renderCatalog();
    if (sectionsDialog.open) sectionsDialog.close();
  });
}

function matchingProducts(filters) {
  const selected = filters.getAll("category");
  const min = filters.get("min");
  const max = filters.get("max");
  const terms = normalizeSearch(searchInput.value).trim().split(/\s+/).filter(Boolean);
  return storefrontProducts.filter((product) => {
    const categoryMatches = !selected.length || selected.includes(product.category);
    const searchable = normalizeSearch([product.title, product.name, product.category, product.sku].join(" "));
    const price = product.pack_price_kopecks / 100;
    return categoryMatches && (!min || price >= Number(min)) && (!max || price <= Number(max))
      && (!filters.has("in-stock") || product.stock_packs > 0)
      && terms.every((term) => searchable.includes(term));
  });
}

function productCount(count) {
  const noun = {one: "товар", few: "товара", many: "товаров"}[plurals.select(count)];
  return `${count} ${noun}`;
}

function selectSample(product) {
  byId("shop-sample-title").textContent = product.title;
  byId("shop-sample-description").textContent = product.sku
    ? "Этот товар можно оформить через демонстрационную корзину на публичной витрине."
    : "Это демонстрационный товар, доступный для просмотра.";
  byId("shop-sample").showModal();
}

function productPhoto(product) {
  const photo = element("div", "", "shop-product-image");
  if (product.photo) photo.dataset.catalogPhoto = product.photo;
  if (product.image) {
    photo.dataset.image = product.image;
    const img = document.createElement("img");
    img.src = product.image === "tile" ? "/assets/storefront/tile.png" : "/assets/storefront/plaster-wool.png";
    img.alt = "";
    photo.append(img);
  }
  if (product.productPhoto) {
    photo.dataset.productPhoto = "";
    const img = document.createElement("img");
    img.src = `/assets/storefront/${product.productPhoto}`;
    img.alt = "";
    photo.append(img);
  }
  return photo;
}

function productCard(product) {
  const item = element("article", "", "shop-product");
  const title = element("h3", product.title);
  if (product.mobileTitle) {
    title.replaceChildren(element("span", product.title, "desktop-title"), element("span", product.mobileTitle, "mobile-title"));
  }
  const body = element("div", "", "shop-product-body");
  body.append(
    element("p", product.caption, "shop-product-caption"),
    title,
    element("p", `${money.format(product.pack_price_kopecks / 100)} / ${product.unit} · ${product.size}`, "shop-product-price"),
    element("p", `В наличии ${product.stock_packs} ${product.stockUnit}`, "shop-product-stock"),
  );
  const orderable = product.sku && (!live || product.pack_area_m2 !== null);
  const actionLabel = orderable ? "В корзину" : "Подробнее";
  const productAction = button(actionLabel, () => orderable ? addProduct(product) : selectSample(product));
  productAction.setAttribute("aria-label", `${actionLabel}: ${product.title}`);
  item.append(productPhoto(product), body, productAction);
  return item;
}

function renderCatalog() {
  const items = matchingProducts(applied);
  if (sort === "price-up") items.sort((a, b) => a.pack_price_kopecks - b.pack_price_kopecks);
  if (sort === "price-down") items.sort((a, b) => b.pack_price_kopecks - a.pack_price_kopecks);
  if (sort === "name") items.sort((a, b) => a.title.localeCompare(b.title, "ru"));
  catalog.replaceChildren(...items.map(productCard));
  byId("shop-catalog-count").textContent = productCount(items.length);
  byId("shop-catalog-status").textContent = items.length ? "" : "Товары по заданным условиям не найдены.";
  for (const control of categoryButtons) control.setAttribute("aria-pressed", String(control.dataset.category === category));
}

function updateFilterCount() {
  const count = matchingProducts(new FormData(filterForm)).length;
  byId("shop-apply-filters").textContent = `Показать ${productCount(count)}`;
}

filterForm.addEventListener("input", updateFilterCount);
filterForm.addEventListener("reset", () => queueMicrotask(updateFilterCount));
filterForm.addEventListener("submit", (event) => {
  event.preventDefault();
  applied = new FormData(filterForm);
  const selected = applied.getAll("category");
  category = selected.length === 1 ? selected[0] : selected.length ? null : "";
  renderCatalog();
  byId("shop-filters").close();
});

for (const control of byId("shop-sort").querySelectorAll("[data-sort]")) {
  control.addEventListener("click", () => {
    sort = control.dataset.sort;
    const sortMenu = byId("shop-sort");
    for (const option of sortMenu.querySelectorAll("[data-sort]")) option.setAttribute("aria-pressed", String(option === control));
    sortMenu.open = false;
    sortMenu.querySelector("summary").focus();
    renderCatalog();
  });
}

searchInput.addEventListener("input", () => {
  if (basket.hidden) renderCatalog();
});
byId("shop-search").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!basket.hidden) {
    filterForm.reset();
    applied = new FormData(filterForm);
    category = "";
    navigateShop(shopUrl);
    return;
  }
  renderCatalog();
});
byId("shop-sections-open").addEventListener("click", () => sectionsDialog.showModal());
byId("shop-filters-open").addEventListener("click", () => {
  for (const input of filterForm.elements) {
    if (input.type === "checkbox") input.checked = applied.getAll(input.name).includes(input.value);
    if (input.type === "number") input.value = applied.get(input.name);
  }
  updateFilterCount();
  byId("shop-filters").showModal();
});

async function loadCatalog() {
  try {
    const products = await request("/shop/catalog");
    const cards = products.map((product) => ({
        ...product,
        title: product.name,
        category: "Плитка",
        caption: product.use_case === "wall" ? "Плитка · для стен" : "Плитка · для пола",
        unit: "уп.",
        size: product.pack_area_m2 === null ? "" : `${decimal.format(product.pack_area_m2)} м²`,
        stockUnit: "уп.",
        ...productCards[product.sku],
    }));
    storefrontProducts = [
      ...cards.filter((product) => product.sku === "TILE-GRAY"),
      ...samples.slice(0, 2),
      ...cards.filter((product) => product.sku !== "TILE-GRAY"),
      ...samples.slice(2),
    ];
    renderCatalog();
  } catch {
    byId("shop-catalog-status").textContent = "Каталог пока недоступен. Обновите страницу для повторной попытки.";
  }
}

aiMode.checked = false;
byId("shop-checkout-mode").textContent = "Демонстрационная оплата";
byId("shop-checkout-mode").hidden = live;
showPage();
restoreCart();
loadCatalog();
loadChatConfig();

if (live) {
  byId("shop-footer").textContent = "Заказы записываются в тестовую 1С. Счета выставляются в тестовом магазине ЮKassa.";
  if (liveOrderId) {
    action(async () => updateOrder(await request(`${ordersPath}/${liveOrderId}`)));
  }
}
