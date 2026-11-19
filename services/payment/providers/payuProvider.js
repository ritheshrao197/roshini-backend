const PaymentProvider = require("../interfaces/paymentProvider");
const crypto = require("crypto");
const axios = require("axios");
const userModel = require("../../../models/users");

// PayU status → our outcome. Anything not listed is treated as still pending.
const PAYU_FAILED_STATUSES = ["failure", "failed", "usercancelled", "dropped", "bounced", "cancelled"];
function mapPayUStatus(status) {
  const s = String(status || "").trim().toLowerCase();
  if (s === "success") return "SUCCESS";
  if (PAYU_FAILED_STATUSES.includes(s)) return "FAILED";
  return "PENDING";
}

function sha512(text) {
  return crypto.createHash("sha512").update(text).digest("hex");
}

function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || "").toLowerCase());
  const y = Buffer.from(String(b || "").toLowerCase());
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// PayU hashes these fields as-is, so keep them free of the "|" separator and odd characters.
function cleanField(value, fallback, max = 60) {
  const cleaned = String(value || "").replace(/[|]/g, " ").replace(/[^\p{L}\p{N} .@_+-]/gu, "").trim().slice(0, max);
  return cleaned || fallback;
}

class PayUProvider extends PaymentProvider {
  constructor() {
    super();
    this.key = process.env.PAYU_KEY || "";
    this.salt = process.env.PAYU_SALT || "";
    
    const isProd = process.env.NODE_ENV === "production";
    const defaultBaseUrl = isProd 
      ? "https://secure.payu.in" 
      : "https://test.payu.in";
      
    this.baseUrl = process.env.PAYU_BASE_URL || defaultBaseUrl;
    
    // Set checkout action URL
    if (this.baseUrl.endsWith("/_payment") || this.baseUrl.endsWith("/v2/payments")) {
      this.action = this.baseUrl;
    } else {
      this.action = `${this.baseUrl}/_payment`;
    }

    // Set verification postservice URL
    if (isProd || this.baseUrl.includes("secure.payu.in") || this.baseUrl.includes("api.payu.in")) {
      this.verifyUrl = "https://info.payu.in/merchant/postservice?form=2";
    } else {
      this.verifyUrl = "https://test.payu.in/merchant/postservice?form=2";
    }
  }

  async initiatePayment(order) {
    if (!this.key) {
      throw new Error("PayU Merchant Key (PAYU_KEY) is not configured in the server environment variables.");
    }
    if (!this.salt) {
      throw new Error("PayU Salt (PAYU_SALT) is not configured in the server environment variables.");
    }
    if (!process.env.BACKEND_URL) {
      throw new Error("BACKEND_URL is not configured in the server environment variables.");
    }

    let userObj = null;
    if (order.user && typeof order.user === "object" && order.user.email) {
      userObj = order.user;
    } else if (order.user) {
      userObj = await userModel.findById(order.user).lean().exec();
    }

    const txnid = order.payment.transactionId;
    if (String(txnid).length > 25) {
      throw new Error(`PayU transaction ID must be at most 25 characters (got ${String(txnid).length}).`);
    }
    // Send the amount with two decimals; the same string goes into the hash and the form.
    const amount = Number(order.amount).toFixed(2);
    const productinfo = "Roshinis Home Products Purchase";
    const firstname = cleanField(userObj && userObj.name, "Customer");
    const email = cleanField(userObj && userObj.email, "customer@example.com", 100);
    const phone = order.phone ? String(order.phone).replace(/\D/g, "").slice(-10) : (userObj && userObj.phone ? String(userObj.phone).replace(/\D/g, "").slice(-10) : "0000000000");

    const surl = `${process.env.BACKEND_URL}/api/payment/payu-webhook`;
    const furl = `${process.env.BACKEND_URL}/api/payment/payu-webhook`;

    // SHA512: key|txnid|amount|productinfo|firstname|email|udf1-5||||||salt
    const hashString = `${this.key}|${txnid}|${amount}|${productinfo}|${firstname}|${email}|||||||||||${this.salt}`;
    const hash = sha512(hashString);

    return {
      gateway: "PAYU",
      transactionId: txnid,
      action: this.action,
      key: this.key,
      txnid,
      amount,
      productinfo,
      firstname,
      email,
      phone,
      surl,
      furl,
      hash,
      additionalFields: {
        key: this.key,
        txnid,
        amount,
        productinfo,
        firstname,
        email,
        phone,
        surl,
        furl,
        hash
      }
    };
  }

  async verifyCallback(payload) {
    const p = payload || {};
    const { txnid, mihpayid, amount, status, hash } = p;
    if (!txnid || !hash) {
      throw new Error("PayU callback is missing txnid or hash.");
    }

    // Reverse hash: [additional_charges|]salt|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key
    const udf = [5, 4, 3, 2, 1].map(n => p[`udf${n}`] || "").join("|");
    let reverseHashString = `${this.salt}|${status}||||||${udf}|${p.email || ""}|${p.firstname || ""}|${p.productinfo || ""}|${amount}|${txnid}|${this.key}`;
    if (p.additional_charges) {
      reverseHashString = `${p.additional_charges}|${reverseHashString}`;
    }

    if (!safeEqualHex(hash, sha512(reverseHashString))) {
      throw new Error("PayU Hash verification failed.");
    }

    const outcome = mapPayUStatus(status);
    return {
      success: outcome === "SUCCESS",
      status: outcome, // SUCCESS | FAILED | PENDING
      gateway: "PAYU",
      transactionId: txnid,
      gatewayTransactionId: mihpayid,
      // The order amount, excluding any PayU convenience fee added on top
      amount: Number(amount),
      rawResponse: payload
    };
  }

  async getPaymentStatus(transactionId) {
    // Implement PayU Verify API Call (Command: verify_payment)
    // Formula: key|command|var1|salt
    const command = "verify_payment";
    const hashString = `${this.key}|${command}|${transactionId}|${this.salt}`;
    const hash = sha512(hashString);

    const params = new URLSearchParams();
    params.append('key', this.key);
    params.append('command', command);
    params.append('var1', transactionId);
    params.append('hash', hash);

    try {
      const response = await axios.post(this.verifyUrl, params.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      });
      
      const data = response.data;
      if (data.status === 1 && data.transaction_details && data.transaction_details[transactionId]) {
        const details = data.transaction_details[transactionId];
        const outcome = mapPayUStatus(details.status);
        return {
          success: outcome === "SUCCESS",
          status: outcome,
          gateway: "PAYU",
          transactionId,
          gatewayTransactionId: details.mihpayid,
          amount: Number(details.amt),
          rawResponse: details
        };
      }
      throw new Error(data.msg || "Status verification failed");
    } catch (err) {
      throw new Error(`PayU getPaymentStatus Error: ${err.message}`);
    }
  }

  async refund(order) {
    throw new Error("PayU Refund not implemented");
  }

  async cancelPayment(order) {
    throw new Error("PayU Cancel Payment not implemented");
  }
}

module.exports = PayUProvider;
module.exports.mapPayUStatus = mapPayUStatus;
