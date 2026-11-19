const request = require("supertest");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");

process.env.NODE_ENV = "test";
process.env.DATABASE = "mongodb://127.0.0.1:27017/roshinis_telegram_test_db?replicaSet=rs0";
process.env.TELEGRAM_BOT_TOKEN = "123456:TEST-TOKEN";
process.env.TELEGRAM_CHAT_ID = "-100200300";
process.env.TELEGRAM_ADMIN_IDS = "111";
process.env.TELEGRAM_WEBHOOK_SECRET = "test-webhook-secret";

const app = require("../app");
const orderModel = require("../models/orders");
const productModel = require("../models/products");
const userModel = require("../models/users");
const { JWT_SECRET } = require("../config/keys");
const { getBot } = require("../services/telegram/bot");
const notifier = require("../services/telegram/notifier");
const { renderOrder, parseCallback } = require("../services/telegram/render");

// ── Fake Telegram API: record every call instead of hitting the network ──
const calls = [];
let nextMessageId = 5000;
function fakeTelegram(method, payload) {
  calls.push({ method, payload });
  switch (method) {
    case "getMe":
      return { id: 999, is_bot: true, first_name: "Test Bot", username: "test_orders_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
    case "sendMessage":
      return { message_id: ++nextMessageId, date: 0, chat: { id: Number(payload.chat_id), type: "group", title: "Orders" }, text: payload.text };
    default:
      return true;
  }
}
const transformer = async (prev, method, payload) => ({ ok: true, result: fakeTelegram(method, payload) });
getBot().api.config.use(transformer);
notifier.getApi().config.use(transformer);

const callsOf = method => calls.filter(c => c.method === method);
const settle = () => new Promise(r => setTimeout(r, 150));
const tokenFor = (user, role = "customer") =>
  jwt.sign({ _id: user._id, role: user.userRole, rbacRole: role }, JWT_SECRET, { expiresIn: "1h", algorithm: "HS256" });

function buttonData(keyboard) {
  return keyboard.inline_keyboard.flat().map(b => b.callback_data || b.url);
}

let admin, customer, otherCustomer, product;

async function makeOrder(overrides = {}) {
  return orderModel.create({
    orderNumber: `RHP-TG-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    allProduct: [{ id: product._id, quantitiy: 2, price: 349 }],
    user: customer._id,
    amount: 735,
    transactionId: `tg-test-${Date.now()}-${Math.random()}`,
    address: "Asha <b>&</b> Co, Udupi, Karnataka - 576101, India",
    phone: 9876543210,
    status: "CONFIRMED",
    paymentStatus: "SUCCESS",
    payment: { gateway: "PAYU" },
    pricing: { subtotal: 698, shippingCharge: 37, couponDiscount: 0, total: 735 },
    ...overrides,
  });
}

function postUpdate(update, secret = "test-webhook-secret") {
  const req = request(app).post("/api/telegram/webhook").send({ update_id: Math.floor(Math.random() * 1e9), ...update });
  return secret ? req.set("X-Telegram-Bot-Api-Secret-Token", secret) : req;
}

function tap(order, data, fromId = 111, messageId) {
  return postUpdate({
    callback_query: {
      id: `cb-${Math.random()}`,
      from: { id: fromId, is_bot: false, first_name: "Asha" },
      chat_instance: "ci",
      data,
      message: {
        message_id: messageId || (order.telegram && order.telegram.messageId) || 1,
        date: 0,
        chat: { id: -100200300, type: "group", title: "Orders" },
        text: "order",
      },
    },
  });
}

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await new Promise(resolve => mongoose.connection.once("open", resolve));
  }
  await Promise.all([orderModel.deleteMany({}), productModel.deleteMany({}), userModel.deleteMany({})]);
  admin = await userModel.create({ name: "Store Admin", email: "admin@tgtest.example.com", password: "x".repeat(20), userRole: 1, status: "active" });
  customer = await userModel.create({ name: "Asha", email: "asha@tgtest.example.com", password: "x".repeat(20), userRole: 0, status: "active" });
  otherCustomer = await userModel.create({ name: "Ravi", email: "ravi@tgtest.example.com", password: "x".repeat(20), userRole: 0, status: "active" });
  product = await productModel.create({ pName: "TG Test Nutrimix", pDescription: "d", pPrice: 349, pQuantity: 10, pStatus: "Active" });
});

afterAll(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.connection.close();
});

beforeEach(() => {
  calls.length = 0;
});

describe("Telegram order message rendering", () => {
  it("shows only the buttons valid for the order's state", async () => {
    const unpaid = await makeOrder({ status: "PENDING", paymentStatus: "PENDING" });
    const confirmed = await makeOrder();
    const shipped = await makeOrder({ status: "SHIPPED" });
    const delivered = await makeOrder({ status: "DELIVERED" });

    const ids = o => String(o._id);
    expect(buttonData(renderOrder(unpaid).keyboard)).toEqual(
      expect.arrayContaining([`o:cx:${ids(unpaid)}`])
    );
    expect(buttonData(renderOrder(unpaid).keyboard)).not.toContain(`o:s:${ids(unpaid)}:CONFIRMED`);
    expect(buttonData(renderOrder(confirmed).keyboard)).toEqual(
      expect.arrayContaining([`o:s:${ids(confirmed)}:PACKED`, `o:ship:${ids(confirmed)}`, `o:cx:${ids(confirmed)}`])
    );
    const shippedButtons = buttonData(renderOrder(shipped).keyboard);
    expect(shippedButtons).toContain(`o:s:${ids(shipped)}:DELIVERED`);
    expect(shippedButtons).not.toContain(`o:cx:${ids(shipped)}`);
    expect(buttonData(renderOrder(delivered).keyboard).filter(d => d.startsWith("o:s:"))).toEqual([]);
    expect(buttonData(renderOrder(confirmed).keyboard)).toContain("https://wa.me/919876543210");
  });

  it("escapes customer-provided text and keeps callback data under 64 bytes", async () => {
    const order = await makeOrder();
    const { text, keyboard } = renderOrder(order);
    expect(text).toContain("Asha &lt;b&gt;&amp;&lt;/b&gt; Co");
    expect(text).not.toContain("<b>&</b>");
    keyboard.inline_keyboard.flat().forEach(b => {
      if (b.callback_data) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    });
    expect(parseCallback(`o:s:${order._id}:PACKED`)).toEqual({ action: "s", orderId: String(order._id), status: "PACKED" });
    expect(parseCallback("status:abc:Shipped")).toBeNull();
  });
});

describe("One Telegram message per order", () => {
  it("sends once, then edits the same message", async () => {
    const order = await makeOrder();
    await notifier.notifyNewOrder(order._id);
    expect(callsOf("sendMessage")).toHaveLength(1);
    const stored = await orderModel.findById(order._id);
    expect(stored.telegram.messageId).toBe(nextMessageId);

    await notifier.notifyNewOrder(order._id); // e.g. payment success after "awaiting payment"
    expect(callsOf("sendMessage")).toHaveLength(1);
    expect(callsOf("editMessageText")).toHaveLength(1);
    expect(callsOf("editMessageText")[0].payload.message_id).toBe(stored.telegram.messageId);
  });
});

describe("POST /api/telegram/webhook", () => {
  it("rejects requests without Telegram's secret header", async () => {
    const order = await makeOrder();
    const res = await postUpdate({ callback_query: { id: "x", from: { id: 111 }, chat_instance: "c", data: `o:r:${order._id}` } }, null);
    expect(res.status).toBe(401);
    // grammY may fetch the bot's own info (getMe) on first use, but must not act on the update
    expect(calls.filter(c => c.method !== "getMe")).toHaveLength(0);
  });

  it("refuses button presses from non-admins and leaves the order unchanged", async () => {
    const order = await makeOrder();
    await tap(order, `o:s:${order._id}:PACKED`, 222).expect(200);
    const answer = callsOf("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toMatch(/not allowed/i);
    expect((await orderModel.findById(order._id)).status).toBe("CONFIRMED");
  });

  it("moves an order to PACKED, records who did it and updates the message", async () => {
    const order = await makeOrder();
    await notifier.notifyNewOrder(order._id);
    const withMsg = await orderModel.findById(order._id);
    calls.length = 0;

    await tap(withMsg, `o:s:${order._id}:PACKED`).expect(200);
    await settle();

    const updated = await orderModel.findById(order._id);
    expect(updated.status).toBe("PACKED");
    expect(updated.statusHistory.at(-1)).toMatchObject({ from: "CONFIRMED", to: "PACKED", source: "telegram", telegramId: 111, name: "Asha" });
    expect(callsOf("answerCallbackQuery")[0].payload.text).toMatch(/PACKED/);
    const edit = callsOf("editMessageText").find(c => c.payload.message_id === withMsg.telegram.messageId);
    expect(edit.payload.text).toContain("📦 Packed");
  });

  it("answers with an alert for a move that isn't allowed", async () => {
    const order = await makeOrder({ status: "PACKED" });
    await tap(order, `o:s:${order._id}:DELIVERED`).expect(200);
    const answer = callsOf("answerCallbackQuery")[0];
    expect(answer.payload.show_alert).toBe(true);
    expect(answer.payload.text).toMatch(/cannot move order from PACKED to DELIVERED/i);
    expect((await orderModel.findById(order._id)).status).toBe("PACKED");
  });

  it("asks for a tracking ID and ships the order when the admin replies", async () => {
    const order = await makeOrder({ status: "PACKED" });
    await tap(order, `o:ship:${order._id}`).expect(200);
    const prompt = callsOf("sendMessage")[0];
    expect(prompt.payload.reply_markup.force_reply).toBe(true);
    expect(prompt.payload.text).toContain(`ref:${order._id}`);

    await postUpdate({
      message: {
        message_id: 77,
        date: 0,
        chat: { id: -100200300, type: "group", title: "Orders" },
        from: { id: 111, is_bot: false, first_name: "Asha" },
        text: "ee 123456789 in",
        reply_to_message: {
          message_id: nextMessageId,
          date: 0,
          chat: { id: -100200300, type: "group", title: "Orders" },
          from: { id: 999, is_bot: true, first_name: "Test Bot" },
          text: `🚚 Reply to this message ... ref:${order._id}`,
        },
      },
    }).expect(200);

    const shipped = await orderModel.findById(order._id);
    expect(shipped.status).toBe("SHIPPED");
    expect(shipped.shipmentTrackingId).toBe("EE123456789IN");
    expect(callsOf("sendMessage").at(-1).payload.text).toMatch(/marked shipped with tracking/);
  });

  it("asks for confirmation before cancelling, then restocks a paid order", async () => {
    const order = await makeOrder();
    const before = (await productModel.findById(product._id)).pQuantity;

    await tap(order, `o:cx:${order._id}`).expect(200);
    const confirmKb = callsOf("editMessageText")[0].payload.reply_markup;
    expect(buttonData(confirmKb)).toContain(`o:s:${order._id}:CANCELLED`);
    expect((await orderModel.findById(order._id)).status).toBe("CONFIRMED");

    await tap(order, `o:s:${order._id}:CANCELLED`).expect(200);
    await settle();
    const cancelled = await orderModel.findById(order._id);
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.stockRestored).toBe(true);
    expect((await productModel.findById(product._id)).pQuantity).toBe(before + 2);

    // A second cancel tap must not restock again
    await tap(order, `o:s:${order._id}:CANCELLED`).expect(200);
    expect((await productModel.findById(product._id)).pQuantity).toBe(before + 2);
  });
});

describe("Order route access control", () => {
  it("blocks the all-orders list for guests and customers", async () => {
    await request(app).get("/api/order/get-all-orders").expect(401);
    await request(app).get("/api/order/get-all-orders").set("token", tokenFor(customer)).expect(403);
    const res = await request(app).get("/api/order/get-all-orders").set("token", tokenFor(admin, "super_admin")).expect(200);
    expect(Array.isArray(res.body.Orders)).toBe(true);
  });

  it("lets customers see only their own orders and invoices", async () => {
    const order = await makeOrder();
    await request(app).post("/api/order/user").set("token", tokenFor(otherCustomer)).send({ uId: String(customer._id) }).expect(403);
    const own = await request(app).post("/api/order/user").set("token", tokenFor(customer)).send({ uId: String(customer._id) }).expect(200);
    expect(own.body.Order.length).toBeGreaterThan(0);
    await request(app).get(`/api/order/invoice/${order._id}`).expect(401);
    await request(app).get(`/api/order/invoice/${order._id}`).set("token", tokenFor(otherCustomer)).expect(403);
    await request(app).get(`/api/order/invoice/${order._id}`).set("token", tokenFor(customer)).expect(200);
  });

  it("only staff can update or delete orders; admin updates go through the status service", async () => {
    const order = await makeOrder();
    await request(app).post("/api/order/admin-update-order").send({ oId: String(order._id), status: "SHIPPED" }).expect(401);
    await request(app).post("/api/order/admin-update-order").set("token", tokenFor(customer)).send({ oId: String(order._id), status: "SHIPPED" }).expect(403);
    await request(app).post("/api/order/delete-order").set("token", tokenFor(customer)).send({ oId: String(order._id) }).expect(403);

    const res = await request(app)
      .post("/api/order/admin-update-order")
      .set("token", tokenFor(admin, "super_admin"))
      .send({ oId: String(order._id), status: "Shipped", paymentStatus: "Paid", shipmentTrackingId: "EE987654321IN" })
      .expect(200);
    expect(res.body.order.status).toBe("SHIPPED");
    expect(res.body.order.paymentStatus).toBe("SUCCESS");
    expect(res.body.order.shipmentTrackingId).toBe("EE987654321IN");
    expect(res.body.order.statusHistory.at(-1)).toMatchObject({ from: "CONFIRMED", to: "SHIPPED", source: "admin" });
  });

  it("stops customers placing orders for another account", async () => {
    const res = await request(app)
      .post("/api/order/create-order")
      .set("token", tokenFor(otherCustomer))
      .send({ allProduct: [{ id: String(product._id), quantitiy: 1 }], user: String(customer._id), amount: 0, transactionId: "FREE_x", address: "a - 576101", phone: "9876543210" })
      .expect(403);
    expect(res.body.error).toMatch(/own account/);
  });
});
