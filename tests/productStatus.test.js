const request = require("supertest");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");

process.env.NODE_ENV = "test";
process.env.DATABASE = "mongodb://127.0.0.1:27017/roshinis_product_status_test_db";

const app = require("../app");
const userModel = require("../models/users");
const productModel = require("../models/products");
const { JWT_SECRET } = require("../config/keys");

function tokenFor(userId, userRole) {
  return jwt.sign({ _id: userId, role: userRole, rbacRole: userRole === 1 ? "super_admin" : "customer" }, JWT_SECRET, {
    expiresIn: "1h",
    algorithm: "HS256",
  });
}

describe("PATCH /api/product/:id/status", () => {
  let adminUser;
  let customerUser;
  let product;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) {
      await new Promise((resolve) => mongoose.connection.once("open", resolve));
    }
    adminUser = await userModel.create({
      name: "Status Test Admin",
      email: "status-admin@producttest.example.com",
      password: "irrelevant-hash",
      userRole: 1,
      status: "active",
    });
    customerUser = await userModel.create({
      name: "Status Test Customer",
      email: "status-customer@producttest.example.com",
      password: "irrelevant-hash",
      userRole: 0,
      status: "active",
    });
  });

  beforeEach(async () => {
    product = await productModel.create({
      pName: "Status Test Product",
      pDescription: "A product for testing status toggles",
      pPrice: 100,
      pStatus: "Active",
    });
  });

  afterAll(async () => {
    await userModel.deleteMany({ email: /@producttest\.example\.com$/ });
    await productModel.deleteMany({ pName: "Status Test Product" });
    await mongoose.connection.close();
  });

  it("rejects requests without a valid auth token", async () => {
    await request(app)
      .patch(`/api/product/${product._id}/status`)
      .send({ pStatus: "Disabled" })
      .expect(401);
  });

  it("rejects a logged-in customer (non-admin)", async () => {
    await request(app)
      .patch(`/api/product/${product._id}/status`)
      .set("token", tokenFor(customerUser._id, 0))
      .send({ pStatus: "Disabled" })
      .expect(403);
  });

  it("rejects an invalid status value", async () => {
    await request(app)
      .patch(`/api/product/${product._id}/status`)
      .set("token", tokenFor(adminUser._id, 1))
      .send({ pStatus: "Not A Real Status" })
      .expect(400);
  });

  it("returns 404 for a nonexistent product", async () => {
    const fakeId = new mongoose.Types.ObjectId();
    await request(app)
      .patch(`/api/product/${fakeId}/status`)
      .set("token", tokenFor(adminUser._id, 1))
      .send({ pStatus: "Disabled" })
      .expect(404);
  });

  it("GET /api/product/admin/all-product includes non-Active products (unlike the public list)", async () => {
    await productModel.findByIdAndUpdate(product._id, { pStatus: "Disabled" });

    const publicRes = await request(app).get("/api/product/all-product").expect(200);
    expect(publicRes.body.Products.some((p) => p._id === String(product._id))).toBe(false);

    const adminRes = await request(app)
      .get("/api/product/admin/all-product")
      .set("token", tokenFor(adminUser._id, 1))
      .expect(200);
    expect(adminRes.body.Products.some((p) => p._id === String(product._id))).toBe(true);
  });

  it("allows an admin to toggle status and persists it, without touching other fields", async () => {
    const res = await request(app)
      .patch(`/api/product/${product._id}/status`)
      .set("token", tokenFor(adminUser._id, 1))
      .send({ pStatus: "Disabled" })
      .expect(200);

    expect(res.body.product.pStatus).toBe("Disabled");

    const reloaded = await productModel.findById(product._id);
    expect(reloaded.pStatus).toBe("Disabled");
    expect(reloaded.pName).toBe("Status Test Product");
    expect(reloaded.pPrice).toBe(100);
    expect(reloaded.auditLog.length).toBe(1);
    expect(reloaded.auditLog[0].action).toBe("STATUS_CHANGE");
  });
});
