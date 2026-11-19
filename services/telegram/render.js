const { InlineKeyboard } = require("grammy");
const { getConfig } = require("./config");
const { allowedNextStatuses, normalizeStatus } = require("../order/orderStatusService");

/** Single formatter for order messages, used both when sending and when editing. */

const STATUS_LABEL = {
  PENDING: "⏳ Pending",
  CONFIRMED: "✅ Confirmed",
  PACKED: "📦 Packed",
  SHIPPED: "🚚 Shipped",
  DELIVERED: "🏠 Delivered",
  CANCELLED: "✖️ Cancelled",
};

const PAYMENT_LABEL = {
  PENDING: "⏳ Awaiting payment",
  SUCCESS: "💰 Paid",
  FAILED: "❌ Payment failed",
  REFUNDED: "↩️ Refunded",
};

const MAX_TEXT = 3900; // Telegram limit is 4096

function esc(value) {
  if (value === undefined || value === null) return "";
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function inr(n) {
  const num = Number(n) || 0;
  return "₹" + num.toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

function formatIST(date) {
  if (!date) return "";
  return new Date(date).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function orderLabel(order) {
  return order.orderNumber || String(order._id);
}

function whatsappUrl(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 10) return `https://wa.me/91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return `https://wa.me/${digits}`;
  return null;
}

function paymentLine(order) {
  const label = PAYMENT_LABEL[order.paymentStatus] || esc(order.paymentStatus || "Unknown");
  let via = order.payment && order.payment.gateway ? order.payment.gateway : "";
  if (!via && String(order.transactionId || "").startsWith("FREE_")) via = "Coupon / ₹0 order";
  return via ? `${label} (${esc(via)})` : label;
}

function renderText(order) {
  const cfg = getConfig();
  const status = normalizeStatus(order.status) || "PENDING";
  const lines = [];

  const envTag = cfg.environment === "production" ? "" : ` <i>[${esc(cfg.environment)}]</i>`;
  lines.push(`🛒 <b>Order #${esc(orderLabel(order))}</b>${envTag}`);
  lines.push(`<b>Status:</b> ${STATUS_LABEL[status]} · ${paymentLine(order)}`);
  if (order.createdAt) lines.push(`<b>Placed:</b> ${esc(formatIST(order.createdAt))}`);
  lines.push("");

  const user = order.user && typeof order.user === "object" ? order.user : null;
  const name = user && user.name ? user.name : "Customer";
  lines.push(`👤 ${esc(name)}${user && user.email ? ` (${esc(user.email)})` : ""}`);
  lines.push(`📞 ${esc(order.phone || "N/A")}`);
  lines.push(`📍 ${esc(String(order.address || "N/A").slice(0, 400))}`);
  lines.push("");

  lines.push("<b>Items</b>");
  const items = Array.isArray(order.allProduct) ? order.allProduct : [];
  items.slice(0, 20).forEach(item => {
    const product = item.id && typeof item.id === "object" ? item.id : null;
    const pName = product && product.pName ? product.pName : "Product";
    const variant = item.variantName ? ` (${item.variantName})` : "";
    const price = item.price !== undefined && item.price !== null ? item.price : product && product.pPrice;
    lines.push(`• ${esc(pName)}${esc(variant)} × ${esc(item.quantitiy)}${price !== undefined ? ` — ${inr(price)}` : ""}`);
  });
  if (items.length > 20) lines.push(`…and ${items.length - 20} more`);

  const p = order.pricing || {};
  const money = [];
  if (p.subtotal !== undefined) money.push(`Subtotal ${inr(p.subtotal)}`);
  if (p.shippingCharge !== undefined) money.push(`Delivery ${inr(p.shippingCharge)}`);
  if (order.coupon && order.coupon.code) {
    money.push(`Coupon ${esc(order.coupon.code)} −${inr(order.coupon.discountAmount || 0)}`);
  }
  if (money.length) lines.push(money.join(" · "));
  lines.push(`<b>Total: ${inr(order.amount)}</b>`);

  if (order.shipmentTrackingId) {
    lines.push("");
    lines.push(`🚚 <b>Tracking:</b> <code>${esc(order.shipmentTrackingId)}</code>`);
  }

  const history = Array.isArray(order.statusHistory) ? order.statusHistory.slice(-3) : [];
  if (history.length) {
    lines.push("");
    lines.push("<b>History</b>");
    history.forEach(h => {
      const who = h.name || (h.source === "system" ? "system" : h.source || "");
      lines.push(`${esc(formatIST(h.at))} · ${esc(h.from)} → ${esc(h.to)}${who ? ` by ${esc(who)}` : ""}`);
    });
  }

  let text = lines.join("\n");
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + "…";
  return text;
}

/**
 * Buttons that match the order's current state.
 * @param {Object} order
 * @param {Object} [opts]
 * @param {Boolean} [opts.confirmCancel] - show the "are you sure?" row instead of actions
 */
function renderKeyboard(order, { confirmCancel = false } = {}) {
  const id = String(order._id);
  const kb = new InlineKeyboard();

  if (confirmCancel) {
    kb.text("✖️ Yes, cancel order", `o:s:${id}:CANCELLED`).text("↩️ Keep order", `o:r:${id}`).row();
    return kb;
  }

  const next = allowedNextStatuses(order);
  const actions = [];
  if (next.includes("CONFIRMED")) actions.push(["✅ Confirm", `o:s:${id}:CONFIRMED`]);
  if (next.includes("PACKED")) actions.push(["📦 Packed", `o:s:${id}:PACKED`]);
  if (next.includes("SHIPPED")) actions.push(["🚚 Ship", `o:ship:${id}`]);
  if (next.includes("DELIVERED")) actions.push(["🏠 Delivered", `o:s:${id}:DELIVERED`]);
  actions.forEach(([label, data], i) => {
    kb.text(label, data);
    if (i % 2 === 1) kb.row();
  });
  if (actions.length % 2 === 1) kb.row();
  if (next.includes("CANCELLED")) kb.text("✖️ Cancel order", `o:cx:${id}`).row();

  const wa = whatsappUrl(order.phone);
  const cfg = getConfig();
  if (wa) kb.url("💬 WhatsApp", wa);
  if (cfg.adminUrl) kb.url("🔗 Admin", cfg.adminUrl);
  kb.text("🔄 Refresh", `o:r:${id}`);
  return kb;
}

function renderOrder(order, opts) {
  return { text: renderText(order), keyboard: renderKeyboard(order, opts) };
}

/** Callback data: o:<action>:<orderId>[:<STATUS>] — always well under Telegram's 64-byte limit. */
function parseCallback(data) {
  const m = /^o:(s|ship|cx|r):([0-9a-f]{24})(?::([A-Z]+))?$/.exec(String(data || ""));
  if (!m) return null;
  return { action: m[1], orderId: m[2], status: m[3] || null };
}

module.exports = { renderOrder, renderText, renderKeyboard, parseCallback, esc, inr, orderLabel, STATUS_LABEL };
