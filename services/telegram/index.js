const { webhookCallback } = require("grammy");
const { getConfig } = require("./config");
const { getBot, COMMANDS } = require("./bot");
const notifier = require("./notifier");

/**
 * Starts the Telegram bot for this environment:
 * - webhook: registers BACKEND_URL/api/telegram/webhook with a secret token (production/staging)
 * - polling: long-polls Telegram (local development with a separate bot only)
 * - off:     notifications are still sent, but button presses are not received
 */
async function initTelegram() {
  const cfg = getConfig();
  if (!cfg.token) {
    console.warn("[Telegram] TELEGRAM_BOT_TOKEN not set — Telegram notifications disabled.");
    return;
  }
  if (!cfg.chatId) console.warn("[Telegram] TELEGRAM_CHAT_ID not set — order notifications will not be sent.");
  if (cfg.adminIds.length === 0) console.warn("[Telegram] TELEGRAM_ADMIN_IDS not set — nobody can use the order buttons.");

  const bot = getBot();
  try {
    await bot.init();
    await bot.api.setMyCommands(COMMANDS).catch(err => console.warn("[Telegram] setMyCommands failed:", err.message));

    if (cfg.mode === "webhook") {
      if (!cfg.webhookUrl.startsWith("https://")) {
        console.warn("[Telegram] TELEGRAM_MODE=webhook needs an https BACKEND_URL — buttons will not work.");
        return;
      }
      await bot.api.setWebhook(cfg.webhookUrl, {
        secret_token: cfg.webhookSecret,
        allowed_updates: ["message", "callback_query"],
      });
      console.log(`[Telegram] @${bot.botInfo.username} webhook set to ${cfg.webhookUrl}`);
    } else if (cfg.mode === "polling") {
      await bot.api.deleteWebhook();
      bot.start({
        allowed_updates: ["message", "callback_query"],
        onStart: info => console.log(`[Telegram] @${info.username} polling for updates`),
      }).catch(err => console.error("[Telegram] Polling stopped:", err.message));
    } else {
      console.log(`[Telegram] @${bot.botInfo.username} ready (send-only; set an https BACKEND_URL to enable buttons).`);
    }
  } catch (err) {
    console.error("[Telegram] Startup failed:", err.description || err.message);
  }
}

let handler = null;
/** Express handler for POST /api/telegram/webhook (rejects requests without Telegram's secret header). */
function webhookHandler(req, res, next) {
  const bot = getBot();
  if (!bot) return res.sendStatus(404);
  if (!handler) {
    handler = webhookCallback(bot, "express", {
      secretToken: getConfig().webhookSecret,
      onTimeout: "return",
      timeoutMilliseconds: 9000,
    });
  }
  return handler(req, res, next);
}

async function stopTelegram() {
  const bot = getBot();
  if (bot && bot.isRunning()) await bot.stop();
}

module.exports = { initTelegram, webhookHandler, stopTelegram, notifier };
