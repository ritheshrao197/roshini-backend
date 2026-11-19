const { Api, GrammyError, HttpError } = require("grammy");
const orderModel = require("../../models/orders");
require("../../models/products");
require("../../models/users");
const { getConfig } = require("./config");
const { renderOrder, esc } = require("./render");

/**
 * Outgoing Telegram messages. Each order has one admin message that is created once
 * and then edited in place as payment and fulfilment status change.
 */

let api = null;
let apiToken = null;
function getApi() {
  const { token } = getConfig();
  if (!token) return null;
  if (!api || apiToken !== token) {
    api = new Api(token);
    apiToken = token;
  }
  return api;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Retry once on Telegram rate limits (429) and network errors. */
async function withRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof GrammyError && err.error_code === 429) {
      const wait = Math.min(Number(err.parameters && err.parameters.retry_after) || 1, 30);
      await sleep(wait * 1000);
      return fn();
    }
    if (err instanceof HttpError) {
      await sleep(1000);
      return fn();
    }
    throw err;
  }
}

function loadOrder(orderId) {
  return orderModel
    .findById(orderId)
    .populate("allProduct.id", "pName pPrice")
    .populate("user", "name email");
}

const MESSAGE_OPTS = { parse_mode: "HTML", link_preview_options: { is_disabled: true } };

function isNotModified(err) {
  return err instanceof GrammyError && /message is not modified/i.test(err.description || "");
}
function isMissingMessage(err) {
  return err instanceof GrammyError && /message to edit not found|message_id_invalid|message can't be edited/i.test(err.description || "");
}

// Serialize work per order so a fast payment callback can't race the "new order" send.
const inflight = new Map();
function serialize(orderId, task) {
  const key = String(orderId);
  const prev = inflight.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  inflight.set(key, next);
  next.finally(() => {
    if (inflight.get(key) === next) inflight.delete(key);
  }).catch(() => {});
  return next;
}

async function upsertOrderMessage(orderId, { createIfMissing }) {
  const tg = getApi();
  const { chatId } = getConfig();
  if (!tg || !chatId) return null;

  const order = await loadOrder(orderId);
  if (!order) return null;
  const { text, keyboard } = renderOrder(order);

  if (order.telegram && order.telegram.messageId) {
    try {
      await withRetry(() =>
        tg.editMessageText(order.telegram.chatId || chatId, order.telegram.messageId, text, {
          ...MESSAGE_OPTS,
          reply_markup: keyboard,
        })
      );
      return order;
    } catch (err) {
      if (isNotModified(err)) return order;
      if (!isMissingMessage(err)) throw err;
      // The message was deleted in Telegram; fall through and post a fresh one if allowed.
    }
  }

  if (!createIfMissing) return order;

  const msg = await withRetry(() => tg.sendMessage(chatId, text, { ...MESSAGE_OPTS, reply_markup: keyboard }));
  await orderModel.updateOne(
    { _id: order._id },
    { $set: { telegram: { chatId: String(chatId), messageId: msg.message_id } } }
  );
  return order;
}

/** Post (or update) the admin message for a new order. Never throws. */
async function notifyNewOrder(orderId) {
  try {
    return await serialize(orderId, () => upsertOrderMessage(orderId, { createIfMissing: true }));
  } catch (err) {
    console.error("[Telegram] notifyNewOrder failed:", err.description || err.message);
    return null;
  }
}

/** Re-render an order's existing admin message after a change. Never throws. */
async function refreshOrderMessage(orderId) {
  try {
    return await serialize(orderId, () => upsertOrderMessage(orderId, { createIfMissing: false }));
  } catch (err) {
    console.error("[Telegram] refreshOrderMessage failed:", err.description || err.message);
    return null;
  }
}

async function sendText(text) {
  const tg = getApi();
  const { chatId } = getConfig();
  if (!tg || !chatId) return null;
  try {
    return await withRetry(() => tg.sendMessage(chatId, text, MESSAGE_OPTS));
  } catch (err) {
    console.error("[Telegram] sendText failed:", err.description || err.message);
    return null;
  }
}

async function sendDeploymentNotification(version) {
  const cfg = getConfig();
  const timestamp = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
  const frontendUrl = process.env.CLIENT_URL || process.env.FRONTEND_URL || "";
  const lines = [
    "🚀 <b>Backend deployed</b>",
    "",
    `<b>Version:</b> v${esc(version)}`,
    `<b>Environment:</b> ${esc(cfg.environment)}`,
    `<b>At:</b> ${esc(timestamp)}`,
    `<b>Order buttons:</b> ${cfg.mode === "webhook" ? "✅ webhook" : cfg.mode === "polling" ? "✅ polling" : "⚠️ off (BACKEND_URL is not https)"}`,
  ];
  const links = [];
  if (frontendUrl.startsWith("https://")) links.push(`<a href="${esc(frontendUrl)}">Storefront</a>`);
  if (cfg.backendUrl.startsWith("https://")) links.push(`<a href="${esc(cfg.backendUrl)}/health">API health</a>`);
  if (links.length) lines.push("", links.join(" · "));
  return sendText(lines.join("\n"));
}

module.exports = {
  notifyNewOrder,
  refreshOrderMessage,
  sendText,
  sendDeploymentNotification,
  loadOrder,
  getApi, // exposed so tests can intercept Telegram API calls
  // Backwards-compatible name used by older scripts
  sendOrderNotification: notifyNewOrder,
};
