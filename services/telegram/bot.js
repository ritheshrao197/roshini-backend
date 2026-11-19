const { Bot, GrammyError } = require("grammy");
const orderModel = require("../../models/orders");
const { getConfig, isAdmin } = require("./config");
const { renderOrder, parseCallback, esc, inr, orderLabel, STATUS_LABEL } = require("./render");
const notifier = require("./notifier");
const {
  changeStatus,
  allowedNextStatuses,
  OrderStatusError,
  normalizeStatus,
} = require("../order/orderStatusService");

/** Incoming Telegram updates: order buttons, tracking-ID replies and admin commands. */

const MESSAGE_OPTS = { parse_mode: "HTML", link_preview_options: { is_disabled: true } };

const COMMANDS = [
  { command: "pending", description: "Paid orders waiting to be packed or shipped" },
  { command: "order", description: "Show an order: /order RHP-…" },
  { command: "help", description: "What this bot can do" },
];

const HELP_TEXT = [
  "<b>Roshini's order bot</b>",
  "",
  "New orders arrive here automatically. Use the buttons on each order:",
  "✅ Confirm · 📦 Packed · 🚚 Ship (asks for the India Post tracking ID) · 🏠 Delivered · ✖️ Cancel",
  "The same message updates as the order changes, including changes made in the web admin.",
  "",
  "/pending — paid orders that still need packing or shipping",
  "/order RHP-… — look up one order",
].join("\n");

function actorFrom(ctx) {
  const f = ctx.from || {};
  const name = [f.first_name, f.last_name].filter(Boolean).join(" ") || f.username || String(f.id);
  return { source: "telegram", telegramId: f.id, name };
}

function friendlyError(err) {
  if (err instanceof OrderStatusError) return err.message;
  return "Something went wrong. Please try again.";
}

async function findOrderByRef(ref) {
  const cleaned = String(ref || "").trim().replace(/^#/, "");
  if (!cleaned) return null;
  if (/^[0-9a-f]{24}$/i.test(cleaned)) {
    const byId = await notifier.loadOrder(cleaned);
    if (byId) return byId;
  }
  const escaped = cleaned.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = await orderModel.findOne({ orderNumber: new RegExp(`^${escaped}$`, "i") }).select("_id");
  return found ? notifier.loadOrder(found._id) : null;
}

/** Edit the message the button was pressed on, ignoring "not modified". */
async function editTapped(ctx, order, opts) {
  const { text, keyboard } = renderOrder(order, opts);
  try {
    await ctx.editMessageText(text, { ...MESSAGE_OPTS, reply_markup: keyboard });
  } catch (err) {
    if (!(err instanceof GrammyError && /message is not modified/i.test(err.description || ""))) throw err;
  }
}

function isStoredMessage(ctx, order) {
  const msg = ctx.callbackQuery && ctx.callbackQuery.message;
  return !!(msg && order.telegram && order.telegram.messageId === msg.message_id);
}

function registerHandlers(bot) {
  // Only allow-listed admins may use the bot.
  bot.use(async (ctx, next) => {
    if (ctx.from && isAdmin(ctx.from.id)) return next();
    if (ctx.callbackQuery) {
      await ctx
        .answerCallbackQuery({ text: "⚠️ You are not allowed to manage orders.", show_alert: true })
        .catch(() => {});
    } else if (ctx.chat && ctx.chat.type === "private" && ctx.message) {
      await ctx
        .reply(`This bot is private to Roshini's Home Products admins.\nYour Telegram ID is <code>${ctx.from.id}</code>.`, MESSAGE_OPTS)
        .catch(() => {});
    }
  });

  bot.command(["start", "help"], ctx => ctx.reply(HELP_TEXT, MESSAGE_OPTS));

  bot.command("order", async ctx => {
    const ref = ctx.match;
    if (!ref) return ctx.reply("Usage: <code>/order RHP-…</code>", MESSAGE_OPTS);
    const order = await findOrderByRef(ref);
    if (!order) return ctx.reply(`No order found for <code>${esc(ref)}</code>.`, MESSAGE_OPTS);
    const { text, keyboard } = renderOrder(order);
    return ctx.reply(text, { ...MESSAGE_OPTS, reply_markup: keyboard });
  });

  bot.command("pending", async ctx => {
    const orders = await orderModel
      .find({ status: { $in: ["CONFIRMED", "PACKED"] } })
      .sort({ createdAt: 1 })
      .limit(20)
      .select("orderNumber amount status createdAt");
    if (orders.length === 0) return ctx.reply("🎉 No paid orders waiting. All caught up!");
    const lines = [`<b>${orders.length} order(s) to pack or ship</b> (oldest first)`, ""];
    orders.forEach(o => {
      const hours = Math.floor((Date.now() - new Date(o.createdAt).getTime()) / 36e5);
      const age = hours >= 24 ? `${Math.floor(hours / 24)}d` : `${hours}h`;
      lines.push(`${STATUS_LABEL[normalizeStatus(o.status)] || o.status} · <code>${esc(orderLabel(o))}</code> · ${inr(o.amount)} · ${age} ago`);
    });
    lines.push("", "Send <code>/order RHP-…</code> to act on one.");
    return ctx.reply(lines.join("\n"), MESSAGE_OPTS);
  });

  // Order buttons
  bot.on("callback_query:data", async ctx => {
    const parsed = parseCallback(ctx.callbackQuery.data);
    if (!parsed) {
      return ctx.answerCallbackQuery({ text: "This button is from an older version. Tap 🔄 Refresh on a newer message.", show_alert: true });
    }
    const { action, orderId, status } = parsed;

    try {
      if (action === "r" || action === "cx") {
        const order = await notifier.loadOrder(orderId);
        if (!order) throw new OrderStatusError("Order not found", "NOT_FOUND");
        await editTapped(ctx, order, { confirmCancel: action === "cx" });
        return ctx.answerCallbackQuery(action === "r" ? { text: "Up to date" } : { text: "Confirm the cancellation" });
      }

      if (action === "ship") {
        const order = await notifier.loadOrder(orderId);
        if (!order) throw new OrderStatusError("Order not found", "NOT_FOUND");
        if (!allowedNextStatuses(order).includes("SHIPPED")) {
          throw new OrderStatusError(`Order is ${normalizeStatus(order.status)} and can't be shipped now.`);
        }
        await ctx.reply(
          `🚚 Reply to this message with the <b>India Post tracking ID</b> for order <b>#${esc(orderLabel(order))}</b>.\n` +
            `Send <code>skip</code> to mark it shipped without one.\n\n<i>ref:${order._id}</i>`,
          { ...MESSAGE_OPTS, reply_markup: { force_reply: true, input_field_placeholder: "EE123456789IN" } }
        );
        return ctx.answerCallbackQuery({ text: "Send the tracking ID as a reply" });
      }

      // action === "s": change status
      const { order: updated, changed } = await changeStatus({ orderId, to: status, actor: actorFrom(ctx) });
      const fresh = await notifier.loadOrder(updated._id);
      // The order's main message is refreshed by the status service; edit this one too if it's a different copy.
      if (!isStoredMessage(ctx, fresh)) await editTapped(ctx, fresh);
      return ctx.answerCallbackQuery({
        text: changed ? `#${orderLabel(fresh)} → ${normalizeStatus(fresh.status)}` : "No change needed",
      });
    } catch (err) {
      if (!(err instanceof OrderStatusError)) console.error("[TelegramBot] callback error:", err.description || err.message);
      return ctx.answerCallbackQuery({ text: friendlyError(err), show_alert: true }).catch(() => {});
    }
  });

  // Replies to the "send tracking ID" prompt
  bot.on("message:text", async ctx => {
    const prompt = ctx.message.reply_to_message;
    if (!prompt || !prompt.from || prompt.from.id !== ctx.me.id) return;
    const ref = /ref:([0-9a-f]{24})/.exec(prompt.text || "");
    if (!ref) return;

    const input = ctx.message.text.trim();
    const trackingId = /^skip$/i.test(input) ? undefined : input;
    try {
      const { order } = await changeStatus({ orderId: ref[1], to: "SHIPPED", actor: actorFrom(ctx), trackingId });
      await ctx.reply(
        `✅ <b>#${esc(orderLabel(order))}</b> marked shipped` +
          (order.shipmentTrackingId ? ` with tracking <code>${esc(order.shipmentTrackingId)}</code>` : "") +
          ". The customer has been emailed.",
        { ...MESSAGE_OPTS, reply_parameters: { message_id: ctx.message.message_id } }
      );
    } catch (err) {
      if (!(err instanceof OrderStatusError)) console.error("[TelegramBot] tracking reply error:", err.message);
      await ctx.reply(`⚠️ ${esc(friendlyError(err))}`, MESSAGE_OPTS);
    }
  });

  bot.catch(err => {
    console.error("[TelegramBot] Unhandled error:", err.error && (err.error.description || err.error.message));
  });
}

let bot = null;
function getBot() {
  const { token } = getConfig();
  if (!token) return null;
  if (!bot) {
    bot = new Bot(token);
    registerHandlers(bot);
  }
  return bot;
}

module.exports = { getBot, COMMANDS, HELP_TEXT };
