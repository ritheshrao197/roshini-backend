const orderModel = require("../../models/orders");
const userModel = require("../../models/users");
const inventoryService = require("./inventoryService");

/**
 * Single place where an order's fulfilment status changes.
 * Used by the web admin, the Telegram bot and system jobs, so every path
 * gets the same rules, history, restocking, customer email and Telegram refresh.
 */

const STATUSES = ["PENDING", "CONFIRMED", "PACKED", "SHIPPED", "DELIVERED", "CANCELLED"];

// Allowed next statuses (strict mode). Web admins may override with `force`.
const TRANSITIONS = {
  PENDING: ["CONFIRMED", "CANCELLED"],
  CONFIRMED: ["PACKED", "SHIPPED", "CANCELLED"],
  PACKED: ["SHIPPED", "CANCELLED"],
  SHIPPED: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

// Older labels still used by parts of the admin UI and stored on some legacy orders
const LEGACY_STATUS = {
  "NOT PROCESSED": "PENDING",
  PROCESSING: "CONFIRMED",
};
const LEGACY_PAYMENT_STATUS = { PAID: "SUCCESS" };

class OrderStatusError extends Error {
  constructor(message, code = "INVALID_TRANSITION") {
    super(message);
    this.name = "OrderStatusError";
    this.code = code;
  }
}

function normalizeStatus(value) {
  if (!value) return null;
  const upper = String(value).trim().toUpperCase();
  const mapped = LEGACY_STATUS[upper] || upper;
  return STATUSES.includes(mapped) ? mapped : null;
}

function normalizePaymentStatus(value) {
  if (!value) return null;
  const upper = String(value).trim().toUpperCase();
  const mapped = LEGACY_PAYMENT_STATUS[upper] || upper;
  return ["PENDING", "SUCCESS", "FAILED", "REFUNDED"].includes(mapped) ? mapped : null;
}

/** Stock was taken for this order: paid online, or a ₹0 order placed directly. */
function stockWasReduced(order) {
  return order.paymentStatus === "SUCCESS" || String(order.transactionId || "").startsWith("FREE_");
}

/** Statuses this order may move to next, given its payment state. */
function allowedNextStatuses(order) {
  const current = normalizeStatus(order.status) || "PENDING";
  let next = TRANSITIONS[current] || [];
  // An unpaid online order can only be cancelled; it confirms itself when payment succeeds.
  if (current === "PENDING" && !stockWasReduced(order)) {
    next = next.filter(s => s !== "CONFIRMED");
  }
  return next;
}

function sanitizeTrackingId(value) {
  if (value === undefined || value === null) return undefined;
  const cleaned = String(value).trim().toUpperCase().replace(/\s+/g, "");
  if (cleaned && !/^[A-Z0-9-]{6,40}$/.test(cleaned)) {
    throw new OrderStatusError("Tracking ID should be 6–40 letters/digits (e.g. EE123456789IN).", "INVALID_TRACKING");
  }
  return cleaned;
}

/**
 * Change an order's status.
 * @param {Object} params
 * @param {String} params.orderId
 * @param {String} params.to - target status (legacy labels accepted)
 * @param {Object} params.actor - { source: "admin"|"telegram"|"system", userId?, telegramId?, name? }
 * @param {String} [params.trackingId] - India Post tracking ID (usually when shipping)
 * @param {String} [params.note]
 * @param {Boolean} [params.force] - skip transition rules (web admin override)
 * @returns {Promise<{ order, changed: boolean, from: string }>}
 */
async function changeStatus({ orderId, to, actor = { source: "system" }, trackingId, note, force = false }) {
  const target = normalizeStatus(to);
  if (!target) throw new OrderStatusError(`Unknown status "${to}"`, "UNKNOWN_STATUS");

  const order = await orderModel.findById(orderId);
  if (!order) throw new OrderStatusError("Order not found", "NOT_FOUND");

  const storedStatus = order.status;
  const from = normalizeStatus(storedStatus) || "PENDING";
  const cleanTracking = sanitizeTrackingId(trackingId);

  if (from === target) {
    // Nothing to transition; still allow attaching/updating a tracking ID.
    if (cleanTracking !== undefined && cleanTracking !== (order.shipmentTrackingId || "")) {
      order.shipmentTrackingId = cleanTracking;
      await order.save();
      refreshTelegram(order._id);
    }
    return { order, changed: false, from };
  }

  if (!force && !allowedNextStatuses(order).includes(target)) {
    throw new OrderStatusError(`Cannot move order from ${from} to ${target}.`);
  }

  const historyEntry = {
    from,
    to: target,
    at: new Date(),
    source: actor.source || "system",
    userId: actor.userId || undefined,
    telegramId: actor.telegramId || undefined,
    name: actor.name || undefined,
    note: note || (force && !(TRANSITIONS[from] || []).includes(target) ? "manual override" : undefined),
  };

  const set = { status: target };
  if (cleanTracking !== undefined) set.shipmentTrackingId = cleanTracking;

  // Conditional update: if someone else changed the order meanwhile (e.g. a double tap), fail cleanly.
  const updated = await orderModel.findOneAndUpdate(
    { _id: order._id, status: storedStatus },
    { $set: set, $push: { statusHistory: historyEntry } },
    { returnDocument: "after" }
  );
  if (!updated) {
    throw new OrderStatusError("This order was just updated by someone else. Refresh and try again.", "CONFLICT");
  }

  // Side effects (never undo the status change if one of these fails)
  if (target === "CANCELLED" && stockWasReduced(updated) && !updated.stockRestored) {
    try {
      const claimed = await orderModel.findOneAndUpdate(
        { _id: updated._id, stockRestored: { $ne: true } },
        { $set: { stockRestored: true } },
        { returnDocument: "after" }
      );
      if (claimed) await inventoryService.restoreStock(claimed);
    } catch (err) {
      console.error("[OrderStatus] Restock failed for", String(updated._id), err.message);
    }
  }

  if (target === "SHIPPED") {
    try {
      const user = await userModel.findById(updated.user).select("email");
      if (user && user.email) {
        const EmailService = require("../emailService");
        EmailService.sendOrderShipped(user.email, updated.orderNumber || String(updated._id), updated.shipmentTrackingId);
      }
    } catch (err) {
      console.error("[OrderStatus] Shipped email failed:", err.message);
    }
  }

  if (actor.userId) {
    const logAudit = require("../../config/auditLogger");
    logAudit({
      adminId: actor.userId,
      action: "ORDER_STATUS_CHANGED",
      entityType: "order",
      entityId: updated._id,
      oldValue: { status: from },
      newValue: { status: target, shipmentTrackingId: updated.shipmentTrackingId || null },
      ipAddress: actor.ipAddress || null,
    });
  }

  refreshTelegram(updated._id);
  return { order: updated, changed: true, from };
}

function refreshTelegram(orderId) {
  try {
    const notifier = require("../telegram/notifier");
    notifier.refreshOrderMessage(orderId).catch(err =>
      console.error("[OrderStatus] Telegram refresh failed:", err.message)
    );
  } catch (err) {
    console.error("[OrderStatus] Telegram notifier unavailable:", err.message);
  }
}

module.exports = {
  STATUSES,
  TRANSITIONS,
  OrderStatusError,
  changeStatus,
  allowedNextStatuses,
  normalizeStatus,
  normalizePaymentStatus,
  stockWasReduced,
};
