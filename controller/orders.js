const orderModel = require("../models/orders");
const productModel = require("../models/products");
const userModel = require("../models/users");
const shippingService = require("../services/shipping/shippingService");
const EmailService = require("../services/emailService");
const couponValidationService = require("../services/coupon/couponValidationService");
const couponCalculationService = require("../services/coupon/couponCalculationService");
const couponUsageService = require("../services/coupon/couponUsageService");
const { ulid } = require("ulid");
const orderStatusService = require("../services/order/orderStatusService");

const ORDER_STAFF_ROLES = ["super_admin", "order_manager"];

/** True when the logged-in user may see/manage any order (not just their own). */
async function isOrderStaff(req) {
  if (req.user && ORDER_STAFF_ROLES.includes(req.user.effectiveRole)) return true;
  const id = req.userDetails && req.userDetails._id;
  if (!id) return false;
  const u = await userModel.findById(id).select("role userRole");
  return !!u && (ORDER_STAFF_ROLES.includes(u.role) || u.userRole === 1);
}

function refId(value) {
  if (!value) return "";
  return String(value._id || value);
}

/** Owner of the order, or order staff. */
async function canAccessOrder(req, order) {
  if (refId(order.user) === String(req.userDetails && req.userDetails._id)) return true;
  return isOrderStaff(req);
}

function adminActor(req) {
  return {
    source: "admin",
    userId: (req.user && req.user._id) || (req.userDetails && req.userDetails._id),
    name: req.user && req.user.name,
    ipAddress: req.ip,
  };
}

function statusErrorResponse(res, err) {
  const code = err.code === "NOT_FOUND" ? 404 : err.code === "CONFLICT" ? 409 : 400;
  return res.status(code).json({ error: err.message });
}

class Order {
  async getAllOrders(req, res) {
    try {
      let Orders = await orderModel
        .find({})
        .populate("allProduct.id", "pName pImages pPrice")
        .populate("user", "name email")
        .sort({ _id: -1 });
      if (Orders) {
        return res.json({ Orders });
      }
    } catch (err) {
      console.error("[OrderController] getAllOrders error:", err);
    }
  }

  async getOrderByUser(req, res) {
    let { uId } = req.body;
    if (!uId) {
      return res.json({ message: "All filled must be required" });
    } else {
      try {
        if (String(uId) !== String(req.userDetails._id) && !(await isOrderStaff(req))) {
          return res.status(403).json({ error: "You can only view your own orders" });
        }
        let Order = await orderModel
          .find({ user: uId })
          .populate("allProduct.id", "pName pImages pPrice")
          .populate("user", "name email")
          .sort({ _id: -1 });
        if (Order) {
          return res.json({ Order });
        }
      } catch (err) {
        console.error("[OrderController] getOrderByUser error:", err);
      }
    }
  }

  async getOrderStatus(req, res) {
    try {
      const { orderNumber } = req.params;
      const order = await orderModel.findOne({ orderNumber });
      
      if (!order) {
        return res.status(404).json({ error: "Order not found" });
      }

      return res.status(200).json({
        orderNumber: order.orderNumber,
        status: order.status,
        paymentStatus: order.paymentStatus,
        transactionId: order.payment ? order.payment.transactionId : order.transactionId,
      });
    } catch (err) {
      console.error("[OrderController] getOrderStatus error:", err);
      return res.status(500).json({ error: "Internal server error" });
    }
  }

  async postCreateOrder(req, res) {
    let { allProduct, user, transactionId, address, phone, couponCode } = req.body;
    // The request validator converts phone to a number; the checks below work on text
    phone = phone === undefined || phone === null ? "" : String(phone);
    if (
      !allProduct ||
      !user ||
      !transactionId ||
      !address ||
      !phone
    ) {
      return res.status(400).json({ error: "All fields are required" });
    }

    const phoneRegex = /^\+?[0-9\s\-()]+$/;
    if (!phoneRegex.test(phone)) {
      return res.status(400).json({ error: "Contact number contains invalid characters" });
    }
    const phoneDigits = phone.replace(/\D/g, "");
    if (phoneDigits.length < 10 || phoneDigits.length > 15) {
      return res.status(400).json({ error: "Contact number must be between 10 and 15 digits" });
    }

    try {
      // 1. Prevent duplicate order creations (Idempotency check)
      const existingOrder = await orderModel.findOne({ transactionId });
      if (existingOrder) {
        return res.status(409).json({ error: "Order with this transaction ID already processed" });
      }

      // 2. Fetch User (must be the logged-in user)
      if (refId(user) !== String(req.userDetails._id)) {
        return res.status(403).json({ error: "You can only place orders for your own account" });
      }
      const userObj = await userModel.findById(refId(user));
      if (!userObj) {
        return res.status(404).json({ error: "User not found" });
      }

      // 3. Lock & Validate inventory stock, calculate subtotal securely
      let subtotal = 0;
      let totalWeightGrams = 0;
      const cartItems = [];
      const productMap = new Map(); // Cache products to avoid redundant DB lookups
      for (const item of allProduct) {
        const product = await productModel.findById(item.id);
        if (!product) {
          return res.status(404).json({ error: `Product not found` });
        }
        productMap.set(item.id.toString(), product); // Cache for reuse in step 5
        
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
      }

      // 4. Calculate Shipping and Coupon Discounts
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
        const validation = await couponValidationService.validate(couponCode, userObj, cartItems);
        if (!validation.valid) {
          return res.status(400).json({ error: validation.error });
        }

        const calc = couponCalculationService.calculate(validation.coupon, cartItems, baseShippingCharge);
        if (calc.error) {
          return res.status(400).json({ error: calc.error });
        }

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

      // Verify the frontend's expected amount if sent (optional, but good for UX)
      if (req.body.amount && Math.abs(req.body.amount - total) > 1) {
        console.warn(`Amount mismatch. Frontend: ${req.body.amount}, Backend: ${total}`);
      }

      // 5. Atomically decrement stock — reuse cached products from step 3
      await Promise.all(allProduct.map(async (item) => {
        const product = productMap.get(item.id.toString());
        if (!product) return;
        if (item.variantId && product.pVariants && product.pVariants.length > 0) {
          const variantIndex = product.pVariants.findIndex(v => v._id.toString() === item.variantId || v.weight === item.variantId);
          if (variantIndex !== -1) {
            product.pVariants[variantIndex].quantity -= item.quantitiy;
            product.pSold += item.quantitiy;
            await product.save();
          }
        } else {
          product.pQuantity -= item.quantitiy;
          product.pSold += item.quantitiy;
          await product.save();
        }
      }));

      // 6. Create and save order
      const orderNumber = `RHP-${ulid()}`;
      const newOrder = new orderModel({
        orderNumber,
        allProduct,
        user,
        amount: total, // Secure total
        transactionId,
        address,
        phone,
        coupon: couponSnapshot,
        paymentStatus: total === 0 ? "SUCCESS" : "PENDING",
        status: total === 0 ? "CONFIRMED" : "PENDING",
        pricing: {
          subtotal,
          couponDiscount,
          shippingDiscount: shippingQuote.grossCharge - finalShippingCharge,
          shippingCharge: finalShippingCharge,
          tax: 0,
          total
        }
      });
      const save = await newOrder.save();

      if (save) {
        // Record coupon usage
        if (couponCode) {
          await couponUsageService.recordUsage(couponCode, user, save._id);
        }

        if (userObj.email) {
          EmailService.sendOrderConfirmation(userObj.email, save._id, total).catch(err => {
            console.error("[OrderController] sendOrderConfirmation failed:", err.message);
          });
        }
        EmailService.sendAdminNewOrderAlert("admin@roshinis.com", save._id, total).catch(err => {
          console.error("[OrderController] sendAdminNewOrderAlert failed:", err.message);
        });

        // Telegram admin notification (async, never throws)
        require("../services/telegram/notifier").notifyNewOrder(save._id);
        
        return res.json({ success: "Order created successfully", orderId: save._id });
      }
    } catch (err) {
      console.error("Order processing error:", err);
      return res.status(500).json({ error: "Failed to process order" });
    }
  }

  // Legacy simple status update (admin). Goes through the shared status service.
  async postUpdateOrder(req, res) {
    const { oId, status } = req.body;
    if (!oId || !status) {
      return res.status(400).json({ error: "Order ID and status are required" });
    }
    try {
      await orderStatusService.changeStatus({ orderId: oId, to: status, actor: adminActor(req), force: true });
      return res.json({ success: "Order updated successfully" });
    } catch (err) {
      if (err instanceof orderStatusService.OrderStatusError) return statusErrorResponse(res, err);
      console.error("[OrderController] postUpdateOrder error:", err);
      return res.status(500).json({ error: "Failed to update order" });
    }
  }

  async postDeleteOrder(req, res) {
    let { oId } = req.body;
    if (!oId) {
      return res.json({ error: "All filled must be required" });
    } else {
      try {
        let deleteOrder = await orderModel.findByIdAndDelete(oId);
        if (deleteOrder) {
          return res.json({ success: "Order deleted successfully" });
        }
      } catch (error) {
        console.error("[OrderController] postDeleteOrder error:", error);
      }
    }
  }

  // Get single order by ID (admin detail drawer + invoice)
  async getOrderById(req, res) {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: "Order ID required" });
    try {
      const order = await orderModel
        .findById(id)
        .populate("allProduct.id", "pName pImages pPrice")
        .populate("user", "name email");
      if (!order) return res.status(404).json({ error: "Order not found" });
      if (!(await canAccessOrder(req, order))) return res.status(403).json({ error: "Access denied" });
      return res.json({ order });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: "Failed to fetch order" });
    }
  }

  // Admin: update status, payment status, tracking ID, refund status
  async updateOrderAdmin(req, res) {
    const { oId, status, paymentStatus, shipmentTrackingId, refundStatus } = req.body;
    if (!oId) return res.status(400).json({ error: "Order ID required" });
    try {
      const existing = await orderModel.findById(oId).select("_id status");
      if (!existing) return res.status(404).json({ error: "Order not found" });

      // Payment / refund fields (manual admin corrections)
      const otherFields = {};
      if (paymentStatus) {
        const ps = orderStatusService.normalizePaymentStatus(paymentStatus);
        if (!ps) return res.status(400).json({ error: `Unknown payment status "${paymentStatus}"` });
        otherFields.paymentStatus = ps;
      }
      if (refundStatus) otherFields.refundStatus = refundStatus;
      if (Object.keys(otherFields).length) {
        await orderModel.updateOne({ _id: oId }, { $set: otherFields });
      }

      // Fulfilment status + tracking: shared rules, history, restock, customer email, Telegram refresh.
      // Admins may override the normal order of steps (force).
      if (status || shipmentTrackingId !== undefined) {
        await orderStatusService.changeStatus({
          orderId: oId,
          to: status || orderStatusService.normalizeStatus(existing.status) || "PENDING",
          actor: adminActor(req),
          trackingId: shipmentTrackingId,
          force: true,
        });
      }
      if (!status && Object.keys(otherFields).length) {
        require("../services/telegram/notifier").refreshOrderMessage(oId);
      }

      const updated = await orderModel.findById(oId).populate("user", "name email");
      return res.json({ success: "Order updated", order: updated });
    } catch (err) {
      if (err instanceof orderStatusService.OrderStatusError) return statusErrorResponse(res, err);
      console.error(err);
      return res.status(500).json({ error: "Failed to update order" });
    }
  }

  // Generate invoice data for an order
  async generateInvoice(req, res) {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: "Order ID required" });
    try {
      const order = await orderModel
        .findById(id)
        .populate("allProduct.id", "pName pImages pPrice")
        .populate("user", "name email");
      if (!order) return res.status(404).json({ error: "Order not found" });
      if (!(await canAccessOrder(req, order))) return res.status(403).json({ error: "Access denied" });

      const invoiceData = {
        invoiceNumber: `INV-${order._id.toString().slice(-8).toUpperCase()}`,
        orderId: order._id,
        issuedDate: new Date().toISOString(),
        orderDate: order.createdAt,
        customer: {
          name: order.user ? order.user.name : "N/A",
          email: order.user ? order.user.email : "N/A",
          phone: order.phone,
          address: order.address,
        },
        items: order.allProduct.map((item) => ({
          name: item.id ? item.id.pName : "Product",
          quantity: item.quantitiy,
          unitPrice: item.id ? item.id.pPrice : 0,
          total: item.id ? item.id.pPrice * item.quantitiy : 0,
        })),
        subtotal: order.pricing?.subtotal ?? order.amount,
        shipping: order.pricing?.shippingCharge ?? 0,
        total: order.amount,
        paymentStatus: order.paymentStatus,
        paymentGateway: order.paymentGateway,
        transactionId: order.transactionId,
        fulfillmentStatus: order.status,
        trackingId: order.shipmentTrackingId || null,
        storeName: "Roshini's Home Products",
        storeEmail: "support@roshinis.com",
      };
      return res.json({ invoice: invoiceData });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: "Failed to generate invoice" });
    }
  }
}

const ordersController = new Order();
module.exports = ordersController;
