const byId = (id) => document.getElementById(id);
const money = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" });
const feedback = byId("shop-feedback");
const helper = byId("shop-help");
const productsBySku = new Map();
const catalog = byId("shop-catalog");
const log = byId("shop-messages");
const send = byId("shop-chat").querySelector("button");
const aiMode = byId("shop-ai");
const live = location.pathname.startsWith("/live/");
const ordersPath = live ? "/live/orders" : "/demo/orders";
const chatPath = live ? "/live/chat" : "/shop/chat";
const lastOrderKey = "red-live-order";
let draft = {};
let quoteId = null;
let order = null;
let pending = false;

async function request(path, method = "GET", data) {
  const options = { method };
  if (data !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(data);
  }
  const response = await fetch(path, options);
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
  log.scrollTop = log.scrollHeight;
}

function setBusy(value) {
  pending = value;
  const fixed = [send, byId("shop-example"), byId("shop-save"), byId("shop-invoice"), byId("shop-payment"), byId("shop-quantity").querySelector("button")];
  const dynamic = document.querySelectorAll("#shop-catalog button, #shop-alternatives button");
  for (const control of [...fixed, ...dynamic]) control.disabled = value;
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

function cartCard(line, label) {
  const title = element("h3", line.product.name);
  const marker = element("span", label, "shop-cart-marker");
  const count = element("p", `Нужно ${line.required_packs} уп. · в наличии ${line.product.stock_packs} уп.`);
  const price = element("strong", money.format(line.total_kopecks / 100), "shop-cart-price");
  const card = element("article", "", "shop-cart-item");
  card.append(marker, title, count, price);
  return card;
}

function showQuote(quote) {
  const line = quote.requested;
  const canSave = line.status === "available";
  byId("shop-quote-details").replaceChildren(cartCard(line, canSave ? "Выбранная плитка" : "Не хватает на складе"));
  byId("shop-packs").value = line.required_packs;
  byId("shop-alternatives").replaceChildren(...quote.alternatives.map((alternative) => {
    const card = cartCard(alternative, "Подходящая замена");
    const choose = button("Выбрать замену", () => setCartDraft({ ...draft, sku: alternative.product.sku }));
    choose.setAttribute("aria-label", `Выбрать замену: ${alternative.product.name}`);
    card.append(choose);
    return card;
  }));
  if (!canSave && quote.alternatives.length === 0) {
    byId("shop-alternatives").replaceChildren(element("p", "Подходящей замены в каталоге нет."));
  }
  quoteId = canSave ? crypto.randomUUID() : null;
  byId("shop-save").hidden = !canSave;
  byId("shop-quote").hidden = false;
  byId("shop-quote-link").hidden = false;
  byId("shop-basket-empty").hidden = true;
}

async function sendChat(text, { displayName = text, mode = "local", onReply = () => {} } = {}) {
  await action(async () => {
    const reply = await request(chatPath, "POST", { message: text, draft, mode });
    onReply();
    message(displayName, true);
    const changed = ["sku", "area_m2", "reserve_percent"].some(
      (field) => (reply.draft[field] ?? null) !== (draft[field] ?? null),
    );
    draft = reply.draft;
    message(reply.message);
    if (!changed && !reply.ready_to_quote) return;
    quoteId = null;
    byId("shop-quote").hidden = true;
    byId("shop-quote-link").hidden = true;
    byId("shop-basket-empty").hidden = Boolean(order);
    if (reply.ready_to_quote) showQuote(await request("/quotes", "POST", draft));
  }, byId("shop-chat-feedback"));
}

function updateOrder(result) {
  order = result;
  byId("shop-order").hidden = false;
  byId("shop-basket-empty").hidden = true;
  byId("shop-order-summary").textContent =
    `${result.packs} уп. · ${money.format(result.total_kopecks / 100)}`;
  const statusText = {
    order_created: "Заказ сохранён.",
    awaiting_payment: "Счёт выставлен. Ожидается оплата.",
    payment_confirmed: "Оплата подтверждена.",
    payment_sync: "ЮKassa подтвердила оплату. Повторите проверку, чтобы обновить 1С.",
    invoice_review: "Нужна сверка счёта в ЮKassa.",
    invoice_expired: "Срок действия счёта истёк.",
    onec_review: "Ожидаем подтверждение записи в 1С.",
    new: "Заказ ожидает записи в 1С.",
    cancelled: "Заказ отменён на витрине.",
  };
  byId("shop-order-state").textContent = [
    statusText[result.status],
    result.onec_number && `Заказ 1С ${result.onec_number}.`,
    result.invoice_id && live && `Счёт ${result.invoice_id}.`,
    result.payment_id && live && `Платёж ${result.payment_id}.`,
  ].filter(Boolean).join(" ");
  const paymentLink = byId("shop-payment-link");
  paymentLink.hidden = !result.invoice_url || result.status !== "awaiting_payment";
  if (result.invoice_url) paymentLink.href = result.invoice_url;
  if (live) sessionStorage.setItem(lastOrderKey, result.id);
  byId("shop-invoice").hidden = result.status !== "order_created";
  byId("shop-payment").hidden = !["awaiting_payment", "payment_sync"].includes(result.status);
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
byId("shop-example").addEventListener("click", () => sendChat("Серая плитка на 18 м² с запасом 15%"));
byId("shop-save").addEventListener("click", () => action(async () => {
  if (!quoteId) return;
  updateOrder(await request(`${ordersPath}/${quoteId}`, "PUT", draft));
  quoteId = null;
  byId("shop-save").hidden = true;
}));
byId("shop-invoice").addEventListener("click", () => action(async () => {
  updateOrder(await request(`${ordersPath}/${order.id}/invoice`, "POST"));
}));
byId("shop-payment").addEventListener("click", () => action(async () => {
  updateOrder(await request(`${ordersPath}/${order.id}/${live ? "check" : "simulate-payment"}`, "POST"));
}));

function setCartDraft(nextDraft) {
  return action(async () => {
    const quote = await request("/quotes", "POST", nextDraft);
    draft = nextDraft;
    showQuote(quote);
  });
}

function addProduct(product) {
  const count = draft.sku === product.sku ? Number(byId("shop-packs").value || 0) + 1 : 1;
  return setCartDraft({
    sku: product.sku,
    area_m2: (Number(product.pack_area_m2) * count).toFixed(2),
    reserve_percent: 0,
  });
}

byId("shop-quantity").addEventListener("submit", (event) => {
  event.preventDefault();
  const product = productsBySku.get(draft.sku);
  if (!product) return;
  setCartDraft({
    sku: product.sku,
    area_m2: (Number(product.pack_area_m2) * Number(byId("shop-packs").value)).toFixed(2),
    reserve_percent: 0,
  });
});

async function loadCatalog() {
  const status = byId("shop-catalog-status");
  try {
    const products = await request("/catalog");
    for (const product of products) {
      productsBySku.set(product.sku, product);
      const item = element("article", "", "shop-product");
      const swatch = element("div", "", "shop-swatch");
      swatch.dataset.sku = product.sku;
      swatch.setAttribute("aria-hidden", "true");
      const body = element("div", "", "shop-product-body");
      body.append(
        element("h3", product.name),
        element("p", `${product.pack_area_m2} м² в упаковке · ${money.format(product.pack_price_kopecks / 100)}`),
        button("В корзину", () => addProduct(product)),
      );
      item.append(swatch, body);
      catalog.append(item);
    }
    status.textContent = "";
  } catch {
    status.textContent = "Каталог пока недоступен. Обновите страницу для повторной попытки.";
  }
}

async function loadChatConfig() {
  const status = byId("shop-model-status");
  try {
    const config = await request(`${chatPath}/config`);
    if (config.ai_enabled) {
      aiMode.disabled = false;
      aiMode.checked = !live;
      status.textContent = "Помощник отвечает по каталогу.";
    }
  } catch {
    status.textContent = "Режим ИИ недоступен. Работает локальный режим.";
  }
}

const openHelp = byId("shop-chat-open");
openHelp.addEventListener("click", () => {
  if (helper.open) {
    helper.close();
  } else {
    helper.show();
    openHelp.setAttribute("aria-expanded", "true");
    byId("shop-input").focus();
  }
});
helper.addEventListener("close", () => openHelp.setAttribute("aria-expanded", "false"));
helper.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    helper.close();
    openHelp.focus();
  }
});
byId("shop-quote-link").addEventListener("click", () => {
  helper.close();
  byId("shop-basket").focus();
});

aiMode.checked = false;
loadCatalog();
loadChatConfig();

if (live) {
  byId("shop-payment").textContent = "Проверить оплату";
  byId("shop-footer").textContent = "Заказы записываются в тестовую 1С. Счета выставляются в тестовом магазине ЮKassa.";
  const previous = sessionStorage.getItem(lastOrderKey);
  if (previous) action(async () => updateOrder(await request(`${ordersPath}/${previous}`)));
}
