const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const productModel = require("../models/products");
const shippingService = require("../services/shipping/shippingService");

/**
 * POST /api/shipping/quote
 * Body: { pincode: "560001", items: [{ id, variantId?, quantitiy }] }
 * Returns the delivery charge the checkout endpoints will apply (before coupons).
 */
router.post("/quote", async (req, res) => {
  const { pincode, items } = req.body || {};

  if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
    return res.status(400).json({ error: "items must be a non-empty array" });
  }
  if (pincode && !/^\d{6}$/.test(String(pincode).trim())) {
    return res.status(400).json({ error: "Invalid 6-digit pincode" });
  }

  try {
    let subtotal = 0;
    let totalWeightGrams = 0;

    for (const item of items) {
      const qty = Math.max(1, parseInt(item.quantitiy ?? item.quantity, 10) || 1);
      if (!mongoose.Types.ObjectId.isValid(item.id)) {
        return res.status(400).json({ error: "Invalid product id" });
      }
      const product = await productModel
        .findById(item.id)
        .select("pPrice pVariants shippingWeight productWeight")
        .lean();
      if (!product) return res.status(404).json({ error: "Product not found" });

      let variant = null;
      if (item.variantId && Array.isArray(product.pVariants)) {
        variant = product.pVariants.find(
          (v) => v._id.toString() === String(item.variantId) || v.weight === item.variantId
        );
      }

      subtotal += (variant ? variant.price : product.pPrice) * qty;
      totalWeightGrams += shippingService.itemWeightGrams(product, variant) * qty;
    }

    const quote = shippingService.quote({
      subtotal,
      weightGrams: totalWeightGrams,
      pincode: pincode ? String(pincode).trim() : null,
    });

    return res.json({ success: true, subtotal, ...quote });
  } catch (err) {
    console.error("[Shipping] quote error:", err);
    return res.status(500).json({ error: "Failed to calculate delivery charge" });
  }
});

module.exports = router;
