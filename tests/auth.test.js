const request = require("supertest");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

process.env.NODE_ENV = "test";
process.env.DATABASE = "mongodb://127.0.0.1:27017/roshinis_auth_test_db";

const app = require("../app");
const userModel = require("../models/users");
const refreshTokenModel = require("../models/refreshToken");

describe("Auth API Suite", () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) {
      await new Promise((resolve) => {
        mongoose.connection.once("open", resolve);
      });
    }
  });

  afterAll(async () => {
    await userModel.deleteMany({ email: /@authtest\.example\.com$/ });
    await refreshTokenModel.deleteMany({});
    await mongoose.connection.close();
  });

  describe("POST /api/signup", () => {
    it("creates a new account with a valid strong password", async () => {
      const res = await request(app)
        .post("/api/signup")
        .send({
          name: "Auth Tester",
          email: "signup-success@authtest.example.com",
          password: "StrongP@ss1",
          cPassword: "StrongP@ss1",
        })
        .expect(200);

      expect(res.body).toHaveProperty("success");

      const saved = await userModel.findOne({ email: "signup-success@authtest.example.com" });
      expect(saved).not.toBeNull();
      expect(saved.userRole).toBe(0);
      expect(await bcrypt.compare("StrongP@ss1", saved.password)).toBe(true);
    });

    it("rejects mismatched password confirmation with a validation error", async () => {
      const res = await request(app)
        .post("/api/signup")
        .send({
          name: "Auth Tester",
          email: "signup-mismatch@authtest.example.com",
          password: "StrongP@ss1",
          cPassword: "DoesNotMatch1!",
        })
        .expect(400);

      expect(res.body).toHaveProperty("code", "VALIDATION_ERROR");
    });

    it("rejects a password missing complexity requirements", async () => {
      const res = await request(app)
        .post("/api/signup")
        .send({
          name: "Auth Tester",
          email: "signup-weak@authtest.example.com",
          password: "alllowercase1",
          cPassword: "alllowercase1",
        })
        .expect(200);

      expect(res.body.error).toHaveProperty("password");
      const saved = await userModel.findOne({ email: "signup-weak@authtest.example.com" });
      expect(saved).toBeNull();
    });

    it("rejects a duplicate email", async () => {
      const res = await request(app)
        .post("/api/signup")
        .send({
          name: "Auth Tester",
          email: "signup-success@authtest.example.com",
          password: "StrongP@ss1",
          cPassword: "StrongP@ss1",
        })
        .expect(200);

      expect(res.body.error).toHaveProperty("email", "Email already exists");
    });
  });

  describe("POST /api/signin", () => {
    const signinEmail = "signin-user@authtest.example.com";
    const signinPassword = "StrongP@ss1";

    beforeAll(async () => {
      await userModel.create({
        name: "Signin User",
        email: signinEmail,
        password: bcrypt.hashSync(signinPassword, 10),
        userRole: 0,
        status: "active",
      });

      await userModel.create({
        name: "Blocked User",
        email: "blocked-user@authtest.example.com",
        password: bcrypt.hashSync(signinPassword, 10),
        userRole: 0,
        status: "blocked",
      });
    });

    it("logs in with correct credentials and sets auth cookies", async () => {
      const res = await request(app)
        .post("/api/signin")
        .send({ email: signinEmail, password: signinPassword })
        .expect(200);

      expect(res.body).toHaveProperty("token");
      expect(res.body.user).toHaveProperty("_id");
      expect(res.headers["set-cookie"].some((c) => c.startsWith("token="))).toBe(true);
      expect(res.headers["set-cookie"].some((c) => c.startsWith("refreshToken="))).toBe(true);
    });

    it("rejects an incorrect password without revealing which field was wrong", async () => {
      const res = await request(app)
        .post("/api/signin")
        .send({ email: signinEmail, password: "WrongPassword1!" })
        .expect(200);

      expect(res.body).toHaveProperty("error", "Invalid email or password");
    });

    it("rejects a nonexistent email", async () => {
      const res = await request(app)
        .post("/api/signin")
        .send({ email: "nobody@authtest.example.com", password: signinPassword })
        .expect(200);

      expect(res.body).toHaveProperty("error", "Invalid email or password");
    });

    it("blocks login for a blocked account even with the correct password", async () => {
      const res = await request(app)
        .post("/api/signin")
        .send({ email: "blocked-user@authtest.example.com", password: signinPassword })
        .expect(200);

      expect(res.body.error).toMatch(/blocked/i);
    });
  });

  describe("POST /api/refresh-token", () => {
    it("rejects when no refresh token cookie is present", async () => {
      const res = await request(app)
        .post("/api/refresh-token")
        .expect(401);

      expect(res.body).toHaveProperty("code", "REFRESH_TOKEN_REQUIRED");
    });

    it("rejects an unknown refresh token", async () => {
      const res = await request(app)
        .post("/api/refresh-token")
        .set("Cookie", ["refreshToken=not-a-real-token"])
        .expect(401);

      expect(res.body).toHaveProperty("code", "INVALID_REFRESH_TOKEN");
    });
  });
});
