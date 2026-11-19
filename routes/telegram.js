const express = require("express");
const router = express.Router();
const { webhookHandler } = require("../services/telegram");

// Telegram → bot updates (button presses, replies, commands). Verified by Telegram's secret header.
router.post("/webhook", webhookHandler);

module.exports = router;
