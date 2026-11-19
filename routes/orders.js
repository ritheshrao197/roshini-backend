const express = require("express");
const router = express.Router();
const ordersController = require("../controller/orders");
const { loginCheck } = require("../middleware/auth");
const authorize = require("../middleware/authorize");
const { checkoutLimiter } = require("../middleware/rateLimiter");
const validate = require("../middleware/validate");
const { createOrderSchema, updateOrderSchema } = require("../validators/order.validator");

// Staff who may view and manage all orders
const ORDER_STAFF = ["super_admin", "order_manager"];

// Admin
router.get("/get-all-orders", authorize(ORDER_STAFF), ordersController.getAllOrders);
router.post("/update-order", authorize(ORDER_STAFF), ordersController.postUpdateOrder);
router.post("/admin-update-order", authorize(ORDER_STAFF), validate(updateOrderSchema), ordersController.updateOrderAdmin);
router.post("/delete-order", authorize(["super_admin"]), ordersController.postDeleteOrder);

// Customer (own orders only; staff may see any)
router.post("/order-by-user", loginCheck, ordersController.getOrderByUser);
router.post("/user", loginCheck, ordersController.getOrderByUser);
router.get("/get-order/:id", loginCheck, ordersController.getOrderById);
router.get("/invoice/:id", loginCheck, ordersController.generateInvoice);
router.post("/create-order", loginCheck, checkoutLimiter, validate(createOrderSchema), ordersController.postCreateOrder);

// Public: payment result page polls this; returns status fields only
router.get("/status/:orderNumber", ordersController.getOrderStatus);

module.exports = router;
