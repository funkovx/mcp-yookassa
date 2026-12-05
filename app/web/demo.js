const form = document.querySelector("#quote-form");
const fields = document.querySelector("#fields");
const sku = document.querySelector("#sku");
const area = document.querySelector("#area");
const reserve = document.querySelector("#reserve");
const calculateButton = form.querySelector('button[type="submit"]');
const status = document.querySelector("#status");
const resultTitle = document.querySelector("#result-title");
const quote = document.querySelector("#quote");
const alternatives = document.querySelector("#alternatives");
const alternativeList = document.querySelector("#alternative-list");
const orderButton = document.querySelector("#create-order");
const invoiceButton = document.querySelector("#issue-invoice");
const paymentButton = document.querySelector("#simulate-payment");
const checkoutStatus = document.querySelector("#order-status");
const checkoutSteps = document.querySelectorAll(".timeline li");
let approvedQuote = null;
let demoOrder = null;
let checkoutBusy = false;

const areaFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 6 });
const moneyFormat = new Intl.NumberFormat("ru-RU", {
  style: "currency",
  currency: "RUB",
  trailingZeroDisplay: "stripIfInteger",
});

function showStatus(message, kind) {
  status.textContent = message;
  if (kind) status.dataset.kind = kind;
  else delete status.dataset.kind;
}

function validateInputs() {
  const validArea = validateNumber(area, "Введите площадь от 0,01 до 10 000 м².");
  const validReserve = validateNumber(reserve, "Введите запас от 0 до 100%.");
  calculateButton.disabled = !validArea || !validReserve;
  return validArea && validReserve;
}

function validateNumber(input, rangeMessage) {
  const { validity } = input;
  const error = document.getElementById(input.getAttribute("aria-describedby"));
  let message = "";
  if (validity.badInput) message = "Введите число.";
  else if (validity.stepMismatch && !validity.rangeOverflow && !validity.rangeUnderflow) {
    message = "Укажите до двух знаков после запятой.";
  } else if (!validity.valid) message = rangeMessage;

  if (error.textContent !== message) error.textContent = message;
  if (message) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
  return validity.valid;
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
    const name = document.createElement("span");
    name.textContent = `Выбрать: ${candidate.product.name}`;
    const details = document.createElement("span");
    details.className = "alternative-details";
    const price = moneyFormat.format(candidate.total_kopecks / 100);
    details.textContent = `${candidate.required_packs} уп. · ${price}`;
    button.append(name, details);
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
  const valid = validateInputs();
  approvedQuote = null;
  refreshCheckout();
  quote.hidden = true;
  showStatus(valid ? "Нажмите «Рассчитать», чтобы обновить результат." : "Проверьте параметры заказа.");
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (fields.disabled || !validateInputs()) return;
  const payload = { sku: sku.value, area_m2: area.value, reserve_percent: reserve.value };
  const previousFocus = document.activeElement;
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
    if (document.activeElement === document.body || document.activeElement === previousFocus) {
      resultTitle.focus();
    }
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

  const currentStep = order.payment_id ? 3 : order.invoice_id ? 2 : 1;
  checkoutSteps.forEach((step, index) => {
    step.toggleAttribute("data-complete", index < currentStep);
    if (index === currentStep) step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  });
}

async function runCheckout(button, action, successMessage) {
  if (checkoutBusy) return;
  checkoutBusy = true;
  refreshCheckout();
  delete checkoutStatus.dataset.kind;
  checkoutStatus.textContent = "Обновляем заказ…";
  try {
    demoOrder = await action();
    renderOrder(demoOrder);
    checkoutStatus.dataset.kind = "success";
    checkoutStatus.textContent = successMessage;
  } catch {
    checkoutStatus.dataset.kind = "error";
    checkoutStatus.textContent = "Операция не завершилась. Попробуйте ещё раз.";
  } finally {
    checkoutBusy = false;
    refreshCheckout();
    if (document.activeElement === document.body || document.activeElement === button) {
      const next = checkoutStatus.dataset.kind === "error" ? button :
        [invoiceButton, paymentButton].find((candidate) => !candidate.hidden) ?? checkoutStatus;
      next.focus();
    }
  }
}

orderButton.addEventListener("click", () => {
  if (!approvedQuote) return;
  const { id, payload } = approvedQuote;
  runCheckout(orderButton, async () => {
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
    invoiceButton,
    () => request(`/demo/orders/${demoOrder.id}/invoice`, { method: "POST" }),
    "Счёт выставлен.",
  );
});

paymentButton.addEventListener("click", () => {
  runCheckout(
    paymentButton,
    () => request(`/demo/orders/${demoOrder.id}/simulate-payment`, { method: "POST" }),
    "Оплата подтверждена.",
  );
});

loadCatalog();
