const list = document.getElementById("manager-orders");
const feedback = document.getElementById("manager-feedback");
const currency = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" });
const statusLabels = {
  new: "Ожидает записи в 1С",
  onec_review: "Требуется сверка заказа 1С",
  order_created: "Заказ в 1С, счёт не выставлен",
  invoice_review: "Требуется сверка счёта",
  awaiting_payment: "Ожидает оплаты",
  invoice_expired: "Срок счёта истёк",
  payment_sync: "Оплата проверена, требуется обновить 1С",
  payment_confirmed: "Оплата подтверждена",
  cancelled: "Отменён на витрине",
};

function node(tag, value) {
  const item = document.createElement(tag);
  item.textContent = value;
  return item;
}

async function request(path, action) {
  const headers = { "Content-Type": "application/json" };
  const options = action ? { method: "POST", headers } : {};
  if (action && action !== "check") options.body = JSON.stringify({ action });
  const result = await fetch(path, options);
  if (!result.ok) {
    const body = await result.json().catch(() => ({}));
    throw new Error(typeof body.detail === "string" ? body.detail : "Запрос не выполнен.");
  }
  return result.status === 204 ? null : result.json();
}

function control(order, label, action) {
  const button = node("button", label);
  button.className = "secondary";
  button.type = "button";
  button.addEventListener("click", async () => {
    if (action === "cancel" && !window.confirm("Отменить заказ на витрине? Документ 1С сохранится.")) return;
    if (action === "receipt_noted" && !window.confirm("Вы уже отправили чек вручную?")) return;
    button.disabled = true;
    feedback.textContent = "Проверяем…";
    try {
      await request(`/manager/orders/${order.id}/${action === "check" ? "check" : "decision"}`, action);
      await load();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

function card(order) {
  const item = node("article", "");
  item.className = "panel";
  item.append(node("h2", order.onec_number ? `Заказ 1С ${order.onec_number}` : "Заказ ожидает записи"));
  item.append(node("p", `${order.product_name} · ${order.packs} уп. · ${currency.format(order.total_kopecks / 100)}`));
  item.append(node("p", statusLabels[order.status] || order.status));
  if (order.invoice_id) item.append(node("p", `Счёт ${order.invoice_id}`));
  if (order.payment_id) item.append(node("p", `Платёж ${order.payment_id}`));
  if (order.processed_at) item.append(node("p", "В 1С установлен статус «В работе»."));
  if (order.receipt_noted_at) item.append(node("p", "Менеджер отметил отправку чека."));
  const actions = node("div", "");
  actions.className = "manager-actions";
  if (["awaiting_payment", "payment_sync"].includes(order.status)) {
    actions.append(control(order, "Проверить оплату", "check"));
  }
  if (order.status === "payment_confirmed" && !order.processed_at) {
    actions.append(control(order, "Взять в работу в 1С", "process"));
  }
  if (order.status === "payment_confirmed" && !order.receipt_noted_at) {
    actions.append(control(order, "Отметить отправку чека", "receipt_noted"));
  }
  if (["new", "order_created"].includes(order.status)) {
    actions.append(control(order, "Отменить заказ", "cancel"));
  }
  item.append(actions);
  return item;
}

async function load() {
  try {
    const orders = await request("/manager/orders");
    list.replaceChildren(...orders.map(card));
    feedback.textContent = orders.length ? "" : "Пока нет заказов.";
  } catch (error) {
    feedback.textContent = error.message;
  }
}

document.getElementById("manager-refresh").addEventListener("click", load);
load();
