const request = require("supertest");
const mongoose = require("mongoose");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

process.env.NODE_ENV = "test";
process.env.DATABASE = "mongodb://127.0.0.1:27017/roshinis_payu_test_db?replicaSet=rs0";
process.env.PAYU_KEY = "testkey";
process.env.PAYU_SALT = "testsalt";
process.env.BACKEND_URL = "http://localhost:8000";
process.env.CLIENT_URL = "http://localhost:3000";
process.env.TELEGRAM_BOT_TOKEN = "123456:TEST-TOKEN";
process.env.TELEGRAM_CHAT_ID = "-100200300";
process.env.TELEGRAM_ADMIN_IDS = "111";

const app = require("../app");
const orderModel = require("../models/orders");
const productModel = require("../models/products");
const userModel = require("../models/users");
const { JWT_SECRET } = require("../config/keys");
const PayUProvider = require("../services/payment/providers/payuProvider");
const notifier = require("../services/telegram/notifier");

// Record Telegram API calls instead of sending them
const telegramCalls = [];
notifier.getApi().config.use(async (prev, method, payload) => {
  telegramCalls.push({ method, payload });
  if (method === "sendMessage") return { ok: true, result: { message_id: 1, date: 0, chat: { id: -100200300, type: "group" } } };
  return { ok: true, result: true };
});

const sha512 = s => crypto.createHash("sha512").update(s).digest("hex");
const settle = () => new Promise(r => setTimeout(r, 200));

/** Build a callback body exactly as PayU signs it. */
function payuCallback({ txnid, amount, status, email = "asha@payutest.example.com", firstname = "Asha", additional_charges }) {
  const productinfo = "Roshinis Home Products Purchase";
  let base = `testsalt|${status}|||||||||||${email}|${firstname}|${productinfo}|${amount}|${txnid}|testkey`;
  if (additional_charges) base = `${additional_charges}|${base}`;
  const body = { key: "testkey", txnid, amount, status, email, firstname, productinfo, mihpayid: "403993715531234567", hash: sha512(base) };
  if (additional_charges) body.additional_charges = additional_charges;
  return body;
}

let customer, product;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await new Promise(resolve => mongoose.connection.once("open", resolve));
  }
  await mongoose.connection.dropDatabase();
  customer = await userModel.create({ name: "Asha | Test", email: "asha@payutest.example.com", password: "x".repeat(20), userRole: 0, status: "active" });
  product = await productModel.create({ pName: "PayU Test Ghee", pDescription: "d", pPrice: 600, pQuantity: 10, pStatus: "Active" });
});

afterAll(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.connection.close();
});

beforeEach(() => {
  telegramCalls.length = 0;
});

async function startPayment() {
  const token = jwt.sign({ _id: customer._id, role: 0, rbacRole: "customer" }, JWT_SECRET, { expiresIn: "1h", algorithm: "HS256" });
  const res = await request(app)
    .post("/api/payment/payu")
    .set("token", token)
    .send({ user: String(customer._id), allProduct: [{ id: String(product._id), quantitiy: 1 }], address: "A, Udupi, Karnataka - 576101, India", phone: "9876543210" })
    .expect(200);
  return res.body;
}

describe("PayU checkout", () => {
  it("creates a PayU-valid form: txnid ≤ 25 chars, 2-decimal amount, correct hash, safe firstname", async () => {
    const body = await startPayment();
    const f = body.additionalFields;
    expect(f.txnid.length).toBeLessThanOrEqual(25);
    expect(f.amount).toBe("600.00"); // ₹600 + ₹37 delivery (500g, within Karnataka) − ₹50 off (capped at ₹37) = ₹600
    expect(f.firstname).not.toContain("|");
    const expected = sha512(`testkey|${f.txnid}|${f.amount}|${f.productinfo}|${f.firstname}|${f.email}|||||||||||testsalt`);
    expect(f.hash).toBe(expected);
    expect(f.surl).toBe("http://localhost:8000/api/payment/payu-webhook");
  });

  it("does not send a Telegram message before payment", async () => {
    await startPayment();
    await settle();
    expect(telegramCalls.filter(c => c.method === "sendMessage")).toHaveLength(0);
  });

  it("confirms the order, reduces stock and notifies Telegram when PayU reports success", async () => {
    const { additionalFields: f, orderId } = await startPayment();
    const before = (await productModel.findById(product._id)).pQuantity;

    const res = await request(app).post("/api/payment/payu-webhook").type("form").send(payuCallback({ txnid: f.txnid, amount: f.amount, status: "success", firstname: f.firstname }));
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`http://localhost:3000/payment-status?gateway=payu&txnId=${f.txnid}`);

    const order = await orderModel.findById(orderId);
    expect(order.paymentStatus).toBe("SUCCESS");
    expect(order.status).toBe("CONFIRMED");
    expect((await productModel.findById(product._id)).pQuantity).toBe(before - 1);
    await settle();
    const sent = telegramCalls.filter(c => c.method === "sendMessage");
    expect(sent).toHaveLength(1);
    expect(sent[0].payload.text).toContain("💰 Paid");
  });

  it("accepts a success callback that includes PayU additional charges", async () => {
    const { additionalFields: f, orderId } = await startPayment();
    await request(app).post("/api/payment/payu-webhook").type("form")
      .send(payuCallback({ txnid: f.txnid, amount: f.amount, status: "success", firstname: f.firstname, additional_charges: "12.50" }))
      .expect(302);
    expect((await orderModel.findById(orderId)).paymentStatus).toBe("SUCCESS");
  });

  it("leaves the order open when PayU reports pending", async () => {
    const { additionalFields: f, orderId } = await startPayment();
    await request(app).post("/api/payment/payu-webhook").type("form").send(payuCallback({ txnid: f.txnid, amount: f.amount, status: "pending", firstname: f.firstname })).expect(302);
    const order = await orderModel.findById(orderId);
    expect(order.paymentStatus).toBe("PENDING");
    expect(order.status).toBe("PENDING");
  });

  it("cancels the order on failure without any Telegram message", async () => {
    const { additionalFields: f, orderId } = await startPayment();
    await request(app).post("/api/payment/payu-webhook").type("form").send(payuCallback({ txnid: f.txnid, amount: f.amount, status: "failure", firstname: f.firstname })).expect(302);
    const order = await orderModel.findById(orderId);
    expect(order.paymentStatus).toBe("FAILED");
    expect(order.status).toBe("CANCELLED");
    await settle();
    expect(telegramCalls.filter(c => c.method === "sendMessage")).toHaveLength(0);
  });

  it("redirects back to the store (not an error page) when the hash is wrong, and changes nothing", async () => {
    const { additionalFields: f, orderId } = await startPayment();
    const forged = { ...payuCallback({ txnid: f.txnid, amount: f.amount, status: "success", firstname: f.firstname }), hash: "0".repeat(128) };
    const res = await request(app).post("/api/payment/payu-webhook").type("form").send(forged);
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain("/payment-status?gateway=payu");
    expect((await orderModel.findById(orderId)).paymentStatus).toBe("PENDING");
  });

  it("maps PayU statuses", () => {
    const { mapPayUStatus } = PayUProvider;
    expect(mapPayUStatus("success")).toBe("SUCCESS");
    expect(mapPayUStatus("failure")).toBe("FAILED");
    expect(mapPayUStatus("userCancelled")).toBe("FAILED");
    expect(mapPayUStatus("pending")).toBe("PENDING");
    expect(mapPayUStatus("in progress")).toBe("PENDING");
  });
});
