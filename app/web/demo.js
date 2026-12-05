const form = document.querySelector("#quote-form");
const fields = document.querySelector("#fields");
const sku = document.querySelector("#sku");
const area = document.querySelector("#area");
const reserve = document.querySelector("#reserve");
const status = document.querySelector("#status");
const quote = document.querySelector("#quote");
const alternatives = document.querySelector("#alternatives");
const alternativeList = document.querySelector("#alternative-list");
const orderButton = document.querySelector("#create-order");
const invoiceButton = document.querySelector("#issue-invoice");
const paymentButton = document.querySelector("#simulate-payment");
const checkoutStatus = document.querySelector("#order-status");
let approvedQuote = null;
let demoOrder = null;
let checkoutBusy = false;

const areaFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 6 });
const moneyFormat = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" });

function showStatus(message, kind) {
  status.textContent = message;
  if (kind) status.dataset.kind = kind;
  else delete status.dataset.kind;
}

async function request(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

function renderQuote(data, payload) {
  const line = data.requested;
  const available = line.status === "available";
  const shortage = line.required_packs - line.product.stock_packs;
  showStatus(
    available ? "На складе достаточно плитки." : `Не хватает упаковок: ${shortage}.`,
    available ? "success" : "warning",
  );
  document.querySelector("#product-name").textContent = line.product.name;
  document.querySelector("#target-area").textContent = `${areaFormat.format(data.target_area_m2)} м²`;
  document.querySelector("#packs").textContent = line.required_packs;
  document.querySelector("#stock").textContent = line.product.stock_packs;
  document.querySelector("#coverage").textContent = `${areaFormat.format(line.coverage_m2)} м²`;
  document.querySelector("#price-label").textContent = available ? "Стоимость корзины" : "Расчётная стоимость";
  document.querySelector("#price").textContent = moneyFormat.format(line.total_kopecks / 100);
  alternativeList.replaceChildren();
  for (const candidate of data.alternatives) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    const price = moneyFormat.format(candidate.total_kopecks / 100);
    button.textContent = `Выбрать: ${candidate.product.name} · ${candidate.required_packs} уп. · ${price}`;
    button.addEventListener("click", () => {
      sku.value = candidate.product.sku;
      form.requestSubmit();
    });
    item.append(button);
    alternativeList.append(item);
  }
  alternatives.hidden = data.alternatives.length === 0;
  if (!available && alternatives.hidden) {
    showStatus(`Не хватает упаковок: ${shortage}. Доступной замены в каталоге нет.`, "warning");
  }
  approvedQuote = available ? { id: crypto.randomUUID(), payload } : null;
  refreshCheckout();
  quote.hidden = false;
}

form.addEventListener("input", () => {
  approvedQuote = null;
  refreshCheckout();
  quote.hidden = true;
  showStatus("Нажмите «Рассчитать», чтобы обновить результат.");
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (fields.disabled) return;
  const payload = { sku: sku.value, area_m2: area.value, reserve_percent: reserve.value };
  const focusWasOnAlternative = alternativeList.contains(document.activeElement);
  fields.disabled = true;
  approvedQuote = null;
  refreshCheckout();
  quote.hidden = true;
  showStatus("Считаем упаковки…");
  try {
    const data = await request("/quotes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    renderQuote(data, payload);
  } catch {
    showStatus("Не удалось рассчитать корзину. Проверьте значения и повторите.", "error");
  } finally {
    fields.disabled = false;
    if (focusWasOnAlternative) document.querySelector("#result-title").focus();
  }
});

async function loadCatalog() {
  try {
    const products = await request("/catalog");
    for (const product of products) {
      sku.add(new Option(product.name, product.sku));
    }
    fields.disabled = false;
    showStatus("Нажмите «Рассчитать», чтобы проверить остаток.");
  } catch {
    showStatus("Каталог не загрузился. Обновите страницу для повторной попытки.", "error");
  }
}

function refreshCheckout() {
  orderButton.hidden = !approvedQuote;
  invoiceButton.hidden = demoOrder?.status !== "order_created";
  paymentButton.hidden = demoOrder?.status !== "awaiting_payment";
  for (const button of [orderButton, invoiceButton, paymentButton]) {
    button.disabled = checkoutBusy;
  }
}

function renderOrder(order) {
  const total = moneyFormat.format(order.total_kopecks / 100);
  document.querySelector("#order-step").textContent =
    `Заказ ${order.id} · ${order.sku} · ${order.packs} уп. · ${total}`;
  document.querySelector("#invoice-step").textContent = order.invoice_id
    ? `Счёт ${order.invoice_id} на ${total}.`
    : "Счёт пока не выставлен.";
  document.querySelector("#payment-step").textContent = order.payment_id
    ? `Оплата подтверждена · ${order.payment_id} · ${total}`
    : "Оплата пока не подтверждена.";
}

async function runCheckout(action, successMessage) {
  if (checkoutBusy) return;
  checkoutBusy = true;
  refreshCheckout();
  checkoutStatus.textContent = "Обновляем заказ…";
  try {
    demoOrder = await action();
    renderOrder(demoOrder);
    checkoutStatus.textContent = successMessage;
  } catch {
    checkoutStatus.textContent = "Операция не завершилась. Попробуйте ещё раз.";
  } finally {
    checkoutBusy = false;
    refreshCheckout();
  }
}

orderButton.addEventListener("click", () => {
  if (!approvedQuote) return;
  const { id, payload } = approvedQuote;
  runCheckout(async () => {
    const order = await request(`/demo/orders/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (approvedQuote?.id === id) approvedQuote = null;
    return order;
  }, "Заказ сохранён.");
});

invoiceButton.addEventListener("click", () => {
  runCheckout(
    () => request(`/demo/orders/${demoOrder.id}/invoice`, { method: "POST" }),
    "Счёт выставлен.",
  );
});

paymentButton.addEventListener("click", () => {
  runCheckout(
    () => request(`/demo/orders/${demoOrder.id}/simulate-payment`, { method: "POST" }),
    "Статус заказа обновлён.",
  );
});

loadCatalog();
