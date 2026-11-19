const crypto = require("crypto");

/**
 * Telegram settings, read from the environment on each call (dotenv may load after this module).
 *
 * TELEGRAM_BOT_TOKEN       Bot token from BotFather (required to enable the bot)
 * TELEGRAM_CHAT_ID         Chat that receives order notifications (a private chat or group)
 * TELEGRAM_ADMIN_IDS       Comma-separated Telegram user IDs allowed to press buttons / run commands
 *                          (falls back to ALLOWED_ADMIN_TG_IDS, then to TELEGRAM_CHAT_ID if it is a user)
 * TELEGRAM_WEBHOOK_SECRET  Secret Telegram sends with each webhook call (derived from the token if unset)
 * TELEGRAM_MODE            "webhook" | "polling" | "off". Default: webhook when BACKEND_URL is https, else off.
 *                          Use "polling" only with a bot of your own for local development — it removes the
 *                          bot's webhook.
 */
function getConfig() {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID || "").trim();
  const backendUrl = String(process.env.BACKEND_URL || "").trim().replace(/\/$/, "");
  const clientUrl = String(process.env.CLIENT_URL || process.env.FRONTEND_URL || "").trim().replace(/\/$/, "");

  const adminSource = process.env.TELEGRAM_ADMIN_IDS || process.env.ALLOWED_ADMIN_TG_IDS || "";
  let adminIds = adminSource
    .split(",")
    .map(s => Number(s.trim()))
    .filter(n => Number.isInteger(n) && n > 0);
  if (adminIds.length === 0 && /^\d+$/.test(chatId)) {
    adminIds = [Number(chatId)]; // a positive chat ID is a person's private chat with the bot
  }

  const webhookSecret =
    String(process.env.TELEGRAM_WEBHOOK_SECRET || "").trim() ||
    (token ? crypto.createHash("sha256").update(`roshini-telegram:${token}`).digest("hex").slice(0, 48) : "");

  let mode = String(process.env.TELEGRAM_MODE || "").trim().toLowerCase();
  if (!["webhook", "polling", "off"].includes(mode)) {
    mode = process.env.NODE_ENV === "test" ? "off" : backendUrl.startsWith("https://") ? "webhook" : "off";
  }

  return {
    token,
    chatId,
    adminIds,
    webhookSecret,
    mode,
    backendUrl,
    webhookUrl: backendUrl ? `${backendUrl}/api/telegram/webhook` : "",
    // Telegram only accepts public https links on URL buttons
    adminUrl: clientUrl.startsWith("https://") ? `${clientUrl}/admin` : "",
    environment: process.env.NODE_ENV || "development",
  };
}

function isAdmin(telegramUserId) {
  return getConfig().adminIds.includes(Number(telegramUserId));
}

module.exports = { getConfig, isAdmin };
