const orderModel = require("../models/orders");
const productModel = require("../models/products");
const userModel = require("../models/users");
const shippingService = require("../services/shipping/shippingService");
const paymentService = require("../services/payment/paymentService");
const paymentProcessor = require("../services/payment/paymentProcessor");
const paymentVerificationService = require("../services/payment/paymentVerificationService");
const { ulid } = require("ulid");

class PaymentController {
  
  /**
   * Universal endpoint to initiate payment.
   * Expects req.body to have `gateway` ("PAYU" or "PHONEPE") along with cart/user info.
   */
  async initiatePayment(req, res) {
    const { user, allProduct, address, phone, couponCode, gateway } = req.body;

    if (!user || !allProduct || !address || !phone || !gateway) {
      return res.status(400).json({ error: "All fields including gateway are required" });
    }

    const phoneRegex = /^\+?[0-9\s\-()]+$/;
    if (!phoneRegex.test(phone)) {
      return res.status(400).json({ error: "Contact number contains invalid characters" });
    }
    const phoneDigits = phone.replace(/\D/g, "");
    if (phoneDigits.length < 10 || phoneDigits.length > 15) {
      return res.status(400).json({ error: "Contact number must be between 10 and 15 digits" });
    }

    // Orders can only be placed for the logged-in account
    const bodyUserId = String((user && user._id) || user);
    if (req.userDetails && bodyUserId !== String(req.userDetails._id)) {
      return res.status(403).json({ error: "You can only place orders for your own account" });
    }

    try {
      const userObj = await userModel.findById(bodyUserId);
      if (!userObj) {
        return res.status(404).json({ error: "User not found" });
      }

      let subtotal = 0;
      let totalWeightGrams = 0;
      const cartItems = [];
      const cartSnapshotProducts = [];
      for (const item of allProduct) {
        const product = await productModel.findById(item.id);
        if (!product) return res.status(404).json({ error: `Product not found` });
        
        let price = product.pPrice;
        let variantObj = null;
        if (item.variantId && product.pVariants && product.pVariants.length > 0) {
          variantObj = product.pVariants.find(v => v._id.toString() === item.variantId || v.weight === item.variantId);
        }

        if (variantObj) {
          if (variantObj.quantity < item.quantitiy) {
            return res.status(400).json({
              error: `Insufficient stock for product ${product.pName} (${variantObj.weight}). Available: ${variantObj.quantity}`,
            });
          }
          price = variantObj.price;
        } else {
          if (product.pQuantity < item.quantitiy) {
            return res.status(400).json({
              error: `Insufficient stock for product ${product.pName}. Available: ${product.pQuantity}`,
            });
          }
        }

        subtotal += price * item.quantitiy;
        totalWeightGrams += shippingService.itemWeightGrams(product, variantObj) * item.quantitiy;
        cartItems.push({ product: { ...product.toObject(), pPrice: price }, quantity: item.quantitiy });
        cartSnapshotProducts.push({
          id: product._id,
          name: product.pName,
          variantId: item.variantId || null,
          variantName: item.variantName || null,
          price: price,
          quantity: item.quantitiy
        });
      }

      const shippingQuote = shippingService.quote({
        subtotal,
        weightGrams: totalWeightGrams,
        pincode: shippingService.extractPincode(address),
      });
      // Tariff after the store's "₹50 off above ₹500" delivery discount; coupons apply on top.
      let baseShippingCharge = shippingQuote.shippingCharge;
      let finalShippingCharge = baseShippingCharge;
      let couponDiscount = 0;
      let couponSnapshot = null;

      if (couponCode) {
        const couponValidationService = require("../services/coupon/couponValidationService");
        const couponCalculationService = require("../services/coupon/couponCalculationService");

        const validation = await couponValidationService.validate(couponCode, userObj, cartItems);
        if (!validation.valid) return res.status(400).json({ error: validation.error });

        const calc = couponCalculationService.calculate(validation.coupon, cartItems, baseShippingCharge);
        if (calc.error) return res.status(400).json({ error: calc.error });

        couponDiscount = calc.discountAmount;
        finalShippingCharge = calc.finalShippingCharge;

        couponSnapshot = {
          code: validation.coupon.code,
          type: validation.coupon.type,
          value: validation.coupon.value,
          // Total saved by the coupon, including any delivery charge it waived
          discountAmount: couponDiscount + (baseShippingCharge - finalShippingCharge)
        };
      }

      const total = Math.max(0, subtotal - couponDiscount + finalShippingCharge);

      // Verify frontend amount if provided
      if (req.body.amount && Math.abs(req.body.amount - total) > 1) {
        console.warn(`Amount mismatch. Frontend: ${req.body.amount}, Backend: ${total}`);
      }

      // PayU allows at most 25 characters: "RHP" + ULID time (10) + 11 random chars = 24
      const id = ulid();
      const txnid = `RHP${id.slice(0, 10)}${id.slice(-11)}`;
      const orderNumber = `RHP-${ulid()}`;

      // Create Pending Order
      const newOrder = new orderModel({
        orderNumber,
        allProduct,
        user: userObj._id,
        amount: total,
        transactionId: txnid, // Legacy support, new models use payment.transactionId
        address,
        phone,
        status: "PENDING",
        paymentStatus: "PENDING",
        payment: {
          gateway: gateway.toUpperCase(),
          transactionId: txnid,
        },
        paymentEvents: [{
          event: "INITIATED",
          gateway: gateway.toUpperCase(),
          transactionId: txnid
        }],
        expiresAt: new Date(Date.now() + 30 * 60000), // 30 minutes expiration
        coupon: couponSnapshot,
        pricing: {
          subtotal,
          couponDiscount,
          shippingDiscount: shippingQuote.grossCharge - finalShippingCharge,
          shippingCharge: finalShippingCharge,
          tax: 0,
          total
        },
        cartSnapshot: {
          products: cartSnapshotProducts,
          subtotal,
          shipping: finalShippingCharge,
          coupon: couponSnapshot,
          total
        }
      });
      await newOrder.save();


      const provider = paymentService.getProvider(gateway);
      const orderForPayment = {
        ...newOrder.toObject(),
        user: userObj
      };
      const payload = await provider.initiatePayment(orderForPayment);

      return res.status(200).json({
        success: true,
        orderId: newOrder._id,
        orderNumber: newOrder.orderNumber,
        ...payload
      });

    } catch (err) {
      console.error("Initiate Payment Error:", err);
      return res.status(500).json({ error: "Failed to initiate payment" });
    }
  }

  /**
   * Generic webhook for PayU
   */
  async payuWebhook(req, res) {
    // PayU posts the customer's browser here (surl/furl). Always send them back to the store:
    // the status page re-checks the payment with PayU server-to-server, so a problem here
    // never leaves the customer on an error page.
    const txnid = req.body && req.body.txnid ? String(req.body.txnid) : "";
    const statusPage = `${process.env.CLIENT_URL}/payment-status?gateway=payu&txnId=${encodeURIComponent(txnid)}`;

    try {
      const provider = paymentService.getProvider("PAYU");
      const result = await provider.verifyCallback(req.body);

      if (result.status === "SUCCESS") {
        await paymentProcessor.processSuccess(result);
      } else if (result.status === "FAILED") {
        await paymentProcessor.processFailure({
          ...result,
          errorReason: `PayU status: ${req.body.status}${req.body.error_Message ? ` (${req.body.error_Message})` : ""}`
        });
      }
      // PENDING: leave the order open; reconciliation / the status page will settle it later.
    } catch (err) {
      console.error("PayU Webhook Error:", err.message);
    }
    return res.redirect(statusPage);
  }

  /**
   * Generic webhook for PhonePe
   */
  async phonepeWebhook(req, res) {
    try {
      const provider = paymentService.getProvider("PHONEPE");
      const result = await provider.verifyCallback(req.body, req.headers);

      if (result.success) {
        await paymentProcessor.processSuccess(result);
      } else {
        await paymentProcessor.processFailure({
          ...result,
          errorReason: "PhonePe returned failed status"
        });
      }
      return res.status(200).send("OK"); // PhonePe expects 200 OK
    } catch (err) {
      console.error("PhonePe Webhook Error:", err);
      return res.status(500).send("Webhook Error");
    }
  }

  /**
   * API to verify a specific transaction manually (Polling fallback)
   */
  async verifyPayment(req, res) {
    const { transactionId } = req.params;
    if (!transactionId) {
      return res.status(400).json({ error: "transactionId required" });
    }

    try {
      const result = await paymentVerificationService.verifyTransaction(transactionId);
      return res.status(200).json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
}

module.exports = new PaymentController();
