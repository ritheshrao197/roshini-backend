const request = require("supertest");
const mongoose = require("mongoose");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

process.env.NODE_ENV = "test";
process.env.DATABASE = "mongodb://127.0.0.1:27017/roshinis_payments_test_db?replicaSet=rs0";
process.env.PHONEPE_SALT_KEY = "test-phonepe-salt-key";
process.env.PHONEPE_SALT_INDEX = "1";

const app = require("../app");
const userModel = require("../models/users");
const productModel = require("../models/products");
const orderModel = require("../models/orders");
const paymentService = require("../services/payment/paymentService");
const paymentProcessor = require("../services/payment/paymentProcessor");
const { JWT_SECRET } = require("../config/keys");

function authHeaderFor(userId) {
  return jwt.sign({ _id: userId, role: 0, rbacRole: "customer" }, JWT_SECRET, {
    expiresIn: "1h",
    algorithm: "HS256",
  });
}

function buildPhonepeCallback({ transactionId, gatewayTransactionId, amountInPaise, success = true }) {
  const parsed = {
    code: success ? "PAYMENT_SUCCESS" : "PAYMENT_ERROR",
    data: {
      merchantTransactionId: transactionId,
      transactionId: gatewayTransactionId,
      amount: amountInPaise,
    },
  };
  const base64Response = Buffer.from(JSON.stringify(parsed)).toString("base64");
  const hash = crypto
    .createHash("sha256")
    .update(base64Response + process.env.PHONEPE_SALT_KEY)
    .digest("hex");
  const xVerify = `${hash}###${process.env.PHONEPE_SALT_INDEX}`;
  return { base64Response, xVerify };
}

describe("Checkout & Payment API Suite", () => {
  let testUser;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) {
      await new Promise((resolve) => {
        mongoose.connection.once("open", resolve);
      });
    }
    testUser = await userModel.create({
      name: "Checkout Tester",
      email: "checkout-tester@paymentstest.example.com",
      password: "irrelevant-hash",
      userRole: 0,
      status: "active",
    });
  });

  afterAll(async () => {
    await userModel.deleteMany({ email: /@paymentstest\.example\.com$/ });
    await productModel.deleteMany({ pName: /^Payment Test Product/ });
    await orderModel.deleteMany({ transactionId: /^test-txn-/ });
    await mongoose.connection.close();
  });

  describe("POST /api/payment/create (initiatePayment)", () => {
    it("rejects requests without a valid auth token", async () => {
      await request(app)
        .post("/api/payment/create")
        .send({ user: testUser._id, allProduct: [], address: "x", phone: "9999999999", gateway: "PHONEPE" })
        .expect(401);
    });

    it("rejects when required fields are missing", async () => {
      const res = await request(app)
        .post("/api/payment/create")
        .set("token", authHeaderFor(testUser._id))
        .send({ user: testUser._id, allProduct: [] })
        .expect(400);

      expect(res.body.error).toMatch(/required/i);
    });

    it("rejects an invalid phone number", async () => {
      const product = await productModel.create({
        pName: "Payment Test Product Base",
        pDescription: "desc",
        pPrice: 100,
        pQuantity: 10,
        pStatus: "Active",
      });

      const res = await request(app)
        .post("/api/payment/create")
        .set("token", authHeaderFor(testUser._id))
        .send({
          user: testUser._id,
          allProduct: [{ id: product._id, quantitiy: 1 }],
          address: "123 Test St",
          phone: "not-a-phone!!",
          gateway: "PHONEPE",
        })
        .expect(400);

      expect(res.body.error).toMatch(/invalid characters/i);
    });

    it("rejects insufficient base stock", async () => {
      const product = await productModel.create({
        pName: "Payment Test Product LowStock",
        pDescription: "desc",
        pPrice: 100,
        pQuantity: 2,
        pStatus: "Active",
      });

      const res = await request(app)
        .post("/api/payment/create")
        .set("token", authHeaderFor(testUser._id))
        .send({
          user: testUser._id,
          allProduct: [{ id: product._id, quantitiy: 5 }],
          address: "123 Test St",
          phone: "9999999999",
          gateway: "PHONEPE",
        })
        .expect(400);

      expect(res.body.error).toMatch(/insufficient stock/i);
    });

    it("rejects insufficient variant stock", async () => {
      const product = await productModel.create({
        pName: "Payment Test Product Variant",
        pDescription: "desc",
        pPrice: 100,
        pQuantity: 100,
        pStatus: "Active",
        pVariants: [{ weight: "500g", price: 150, quantity: 1 }],
      });

      const res = await request(app)
        .post("/api/payment/create")
        .set("token", authHeaderFor(testUser._id))
        .send({
          user: testUser._id,
          allProduct: [{ id: product._id, quantitiy: 3, variantId: "500g" }],
          address: "123 Test St",
          phone: "9999999999",
          gateway: "PHONEPE",
        })
        .expect(400);

      expect(res.body.error).toMatch(/insufficient stock/i);
    });

    it("returns 404 for a nonexistent product", async () => {
      const fakeProductId = new mongoose.Types.ObjectId();
      const res = await request(app)
        .post("/api/payment/create")
        .set("token", authHeaderFor(testUser._id))
        .send({
          user: testUser._id,
          allProduct: [{ id: fakeProductId, quantitiy: 1 }],
          address: "123 Test St",
          phone: "9999999999",
          gateway: "PHONEPE",
        })
        .expect(404);

      expect(res.body.error).toMatch(/product not found/i);
    });

    it("creates a PENDING order and delegates to the gateway provider on success", async () => {
      const product = await productModel.create({
        pName: "Payment Test Product Success",
        pDescription: "desc",
        pPrice: 250,
        pQuantity: 10,
        pStatus: "Active",
      });

      const mockInitiate = jest.fn().mockResolvedValue({
        gateway: "PHONEPE",
        transactionId: "mock-txn",
        redirectUrl: "https://example.com/fake-redirect",
      });
      const spy = jest.spyOn(paymentService, "getProvider").mockReturnValue({
        initiatePayment: mockInitiate,
      });

      try {
        const res = await request(app)
          .post("/api/payment/create")
          .set("token", authHeaderFor(testUser._id))
          .send({
            user: testUser._id,
            allProduct: [{ id: product._id, quantitiy: 2 }],
            address: "123 Test St",
            phone: "9999999999",
            gateway: "PHONEPE",
          })
          .expect(200);

        expect(res.body.success).toBe(true);
        expect(res.body.redirectUrl).toBe("https://example.com/fake-redirect");
        expect(mockInitiate).toHaveBeenCalledTimes(1);

        const order = await orderModel.findById(res.body.orderId);
        expect(order).not.toBeNull();
        expect(order.status).toBe("PENDING");
        expect(order.paymentStatus).toBe("PENDING");
        // 250 * 2 = 500 (not > 500, so no ₹50 delivery discount) + India Post parcel charge
        // (no pincode in address → Other States zone, default 500g per item → 1kg slab = ₹67)
        expect(order.pricing.shippingCharge).toBe(67);
        expect(order.amount).toBe(567);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("PhonePe webhook → paymentProcessor.processSuccess (real signature verification)", () => {
    it("confirms the order and reduces stock when the signature is valid", async () => {
      const product = await productModel.create({
        pName: "Payment Test Product Webhook",
        pDescription: "desc",
        pPrice: 100,
        pQuantity: 20,
        pStatus: "Active",
      });

      const txnId = "test-txn-webhook-success";
      await orderModel.create({
        orderNumber: `RHP-${txnId}`,
        allProduct: [{ id: product._id, quantitiy: 2, price: 100 }],
        user: testUser._id,
        amount: 200,
        transactionId: txnId,
        address: "123 Test St",
        phone: 9999999999,
        status: "PENDING",
        paymentStatus: "PENDING",
        payment: { gateway: "PHONEPE", transactionId: txnId },
      });

      const { base64Response, xVerify } = buildPhonepeCallback({
        transactionId: txnId,
        gatewayTransactionId: "PHONEPE-GW-1",
        amountInPaise: 20000,
      });

      await request(app)
        .post("/api/payment/phonepe-webhook")
        .set("X-VERIFY", xVerify)
        .send({ response: base64Response })
        .expect(200);

      const order = await orderModel.findOne({ "payment.transactionId": txnId });
      expect(order.paymentStatus).toBe("SUCCESS");
      expect(order.status).toBe("CONFIRMED");
      expect(order.payment.gatewayTransactionId).toBe("PHONEPE-GW-1");

      const updatedProduct = await productModel.findById(product._id);
      expect(updatedProduct.pQuantity).toBe(18);
      expect(updatedProduct.pSold).toBe(2);
    });

    it("is idempotent: replaying the same valid webhook does not reduce stock twice", async () => {
      const product = await productModel.create({
        pName: "Payment Test Product WebhookReplay",
        pDescription: "desc",
        pPrice: 100,
        pQuantity: 20,
        pStatus: "Active",
      });

      const txnId = "test-txn-webhook-replay";
      await orderModel.create({
        orderNumber: `RHP-${txnId}`,
        allProduct: [{ id: product._id, quantitiy: 2, price: 100 }],
        user: testUser._id,
        amount: 200,
        transactionId: txnId,
        address: "123 Test St",
        phone: 9999999999,
        status: "PENDING",
        paymentStatus: "PENDING",
        payment: { gateway: "PHONEPE", transactionId: txnId },
      });

      const { base64Response, xVerify } = buildPhonepeCallback({
        transactionId: txnId,
        gatewayTransactionId: "PHONEPE-GW-2",
        amountInPaise: 20000,
      });

      await request(app).post("/api/payment/phonepe-webhook").set("X-VERIFY", xVerify).send({ response: base64Response }).expect(200);
      await request(app).post("/api/payment/phonepe-webhook").set("X-VERIFY", xVerify).send({ response: base64Response }).expect(200);

      const updatedProduct = await productModel.findById(product._id);
      expect(updatedProduct.pQuantity).toBe(18); // reduced once, not twice
      expect(updatedProduct.pSold).toBe(2);
    });

    it("rejects a tampered signature and leaves the order untouched", async () => {
      const product = await productModel.create({
        pName: "Payment Test Product Tampered",
        pDescription: "desc",
        pPrice: 100,
        pQuantity: 20,
        pStatus: "Active",
      });

      const txnId = "test-txn-webhook-tampered";
      await orderModel.create({
        orderNumber: `RHP-${txnId}`,
        allProduct: [{ id: product._id, quantitiy: 2, price: 100 }],
        user: testUser._id,
        amount: 200,
        transactionId: txnId,
        address: "123 Test St",
        phone: 9999999999,
        status: "PENDING",
        paymentStatus: "PENDING",
        payment: { gateway: "PHONEPE", transactionId: txnId },
      });

      const { base64Response } = buildPhonepeCallback({
        transactionId: txnId,
        gatewayTransactionId: "PHONEPE-GW-FRAUD",
        amountInPaise: 20000,
      });

      await request(app)
        .post("/api/payment/phonepe-webhook")
        .set("X-VERIFY", "0000000000000000000000000000000000000000000000000000000000000000###1")
        .send({ response: base64Response })
        .expect(500);

      const order = await orderModel.findOne({ "payment.transactionId": txnId });
      expect(order.paymentStatus).toBe("PENDING");
      expect(order.status).toBe("PENDING");

      const updatedProduct = await productModel.findById(product._id);
      expect(updatedProduct.pQuantity).toBe(20); // untouched
    });
  });

  describe("paymentProcessor.processSuccess (direct)", () => {
    it("rejects an amount mismatch and leaves the order/stock untouched", async () => {
      const product = await productModel.create({
        pName: "Payment Test Product AmountMismatch",
        pDescription: "desc",
        pPrice: 100,
        pQuantity: 10,
        pStatus: "Active",
      });

      const txnId = "test-txn-amount-mismatch";
      await orderModel.create({
        orderNumber: `RHP-${txnId}`,
        allProduct: [{ id: product._id, quantitiy: 1, price: 100 }],
        user: testUser._id,
        amount: 100,
        transactionId: txnId,
        address: "123 Test St",
        phone: 9999999999,
        status: "PENDING",
        paymentStatus: "PENDING",
        payment: { gateway: "PHONEPE", transactionId: txnId },
      });

      await expect(
        paymentProcessor.processSuccess({
          gateway: "PHONEPE",
          transactionId: txnId,
          gatewayTransactionId: "PHONEPE-GW-MISMATCH",
          amount: 999, // wrong on purpose
          rawResponse: {},
        })
      ).rejects.toThrow(/amount mismatch/i);

      const order = await orderModel.findOne({ "payment.transactionId": txnId });
      expect(order.paymentStatus).toBe("PENDING");

      const updatedProduct = await productModel.findById(product._id);
      expect(updatedProduct.pQuantity).toBe(10);
    });

    it("reduces variant stock correctly on success", async () => {
      const product = await productModel.create({
        pName: "Payment Test Product VariantSuccess",
        pDescription: "desc",
        pPrice: 100,
        pQuantity: 100,
        pStatus: "Active",
        pVariants: [{ weight: "1kg", price: 180, quantity: 10 }],
      });
      const variantId = product.pVariants[0]._id.toString();

      const txnId = "test-txn-variant-success";
      await orderModel.create({
        orderNumber: `RHP-${txnId}`,
        allProduct: [{ id: product._id, variantId, quantitiy: 4, price: 180 }],
        user: testUser._id,
        amount: 720,
        transactionId: txnId,
        address: "123 Test St",
        phone: 9999999999,
        status: "PENDING",
        paymentStatus: "PENDING",
        payment: { gateway: "PHONEPE", transactionId: txnId },
      });

      await paymentProcessor.processSuccess({
        gateway: "PHONEPE",
        transactionId: txnId,
        gatewayTransactionId: "PHONEPE-GW-VARIANT",
        amount: 720,
        rawResponse: {},
      });

      const updatedProduct = await productModel.findById(product._id);
      expect(updatedProduct.pVariants[0].quantity).toBe(6); // 10 - 4
      expect(updatedProduct.pQuantity).toBe(100); // base stock untouched for variant sale
    });
  });
});
