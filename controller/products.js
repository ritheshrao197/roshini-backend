const productModel = require("../models/products");
const fs = require("fs");
const path = require("path");
const { uploadImage, deleteImage } = require("../services/cloudinaryUpload");
const logger = require("../config/logger");

const PRODUCT_LIST_SELECT = [
  "pName",
  "pDescription",
  "pPrice",
  "pSold",
  "pQuantity",
  "pCategory",
  "image",
  "images",
  "pOffer",
  "pStatus",
  "comparePrice",
  "productWeight",
  "slug",
  "featured",
  "pVariants",
].join(" ");

const safeUnlink = (filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch (e) {
      console.error("[ProductController] Failed to delete local temp file:", e);
    }
  }
};

class Product {
  // Delete Image from Cloudinary
  static async deleteImages(publicIds) {
    if (!publicIds || !Array.isArray(publicIds) || publicIds.length === 0) {
      return;
    }
    for (let i = 0; i < publicIds.length; i++) {
      let publicId = publicIds[i];
      if (!publicId) continue;
      try {
        await deleteImage(publicId);
      } catch (err) {
        console.error("[ProductController] Cloudinary delete error:", err);
      }
    }
  }

  async getAllProduct(req, res) {
    try {
      let Products = await productModel
        .find({ isDeleted: { $ne: true }, pStatus: "Active" })
        .select(PRODUCT_LIST_SELECT)
        .populate("pCategory", "_id cName")
        .sort({ featured: -1, _id: -1 })
        .lean();

      Products = Products.map((product) => ({
        ...product,
        pImages: Array.isArray(product.images)
          ? product.images.map((img) => img.secureUrl).filter(Boolean)
          : [],
      }));

      if (Products) {
        return res.json({ Products });
      }
    } catch (err) {
      console.error("[ProductController] getAllProduct error:", err);
    }
  }

  async getAllAdminProducts(req, res) {
    try {
      let Products = await productModel
        .find({ isDeleted: { $ne: true } })
        .select(PRODUCT_LIST_SELECT)
        .populate("pCategory", "_id cName")
        .sort({ featured: -1, _id: -1 })
        .lean();

      Products = Products.map((product) => ({
        ...product,
        pImages: Array.isArray(product.images)
          ? product.images.map((img) => img.secureUrl).filter(Boolean)
          : [],
      }));

      return res.json({ Products });
    } catch (err) {
      logger.error({ err }, "getAllAdminProducts error");
      return res.status(500).json({ error: "Internal server error" });
    }
  }

  async postAddProduct(req, res) {
    let {
      pName,
      pDescription,
      pPrice,
      pQuantity,
      pCategory,
      pOffer,
      pStatus,
      slug,
      shortDescription,
      productType,
      brandName,
      comparePrice,
      sku,
      lowStockThreshold,
      productWeight,
      ingredients,
      usageInstructions,
      storageInstructions,
      suitableFor,
      bestseller,
      trustBadges,
      canonicalUrl,
      ogImage,
      relatedProducts,
      crossSellProducts,
      comboEligibility,
      shippingWeight,
      packageDimensions,
      allowCoupons,
      limitedTimeOffer,
      offerExpiryDate,
      seoTitle,
      seoDescription,
      tags,
      nutritionalInfo,
      benefits,
      featured,
      pVariants,
    } = req.body;
    let images = req.files;

    const safeJsonParse = (val, defaultVal = []) => {
      if (!val) return defaultVal;
      if (typeof val === "object") return val;
      try {
        return JSON.parse(val);
      } catch (e) {
        return defaultVal;
      }
    };

    // Check if images exists and has at least 1 file
    if (!images || !Array.isArray(images) || images.length === 0) {
      return res.json({ error: "Must need to provide at least 1 product image" });
    }

    // Validation
    if (
      !pName ||
      !pDescription ||
      !pPrice ||
      !pQuantity ||
      !pCategory ||
      !pStatus
    ) {
      if (images) images.forEach((img) => safeUnlink(img.path));
      return res.json({ error: "All required basic fields must be provided" });
    }
    // Validate Name and description
    else if (pName.length > 255 || pDescription.length > 3000) {
      if (images) images.forEach((img) => safeUnlink(img.path));
      return res.json({
        error: "Name 255 & Description must not be 3000 characters long",
      });
    } else {
      let uploadedImages = [];
      try {
        // Enforce gallery limit (max 10 images)
        if (images.length > 10) {
          images.forEach((img) => safeUnlink(img.path));
          return res.status(400).json({ error: "Maximum 10 images allowed per product" });
        }

        let imagesMetadata = safeJsonParse(req.body.imagesMetadata, []);

        // Upload all images to Cloudinary
        for (let i = 0; i < images.length; i++) {
          const img = images[i];
          const uploaded = await uploadImage(img, "products");
          const meta = imagesMetadata.find(m => m.fileIndex === i) || {};
          uploadedImages.push({
            publicId: uploaded.publicId,
            secureUrl: uploaded.secureUrl,
            alt: meta.alt || pName,
            isPrimary: meta.isPrimary || (uploadedImages.length === 0),
          });
          safeUnlink(img.path);
        }

        // Auto-generate slug if not provided
        let finalSlug = slug || pName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)+/g, "");
        let slugExist = await productModel.findOne({ slug: finalSlug });
        if (slugExist) {
          finalSlug = `${finalSlug}-${Date.now()}`;
        }

        // Unique SKU check if provided
        if (sku) {
          let skuExist = await productModel.findOne({ sku });
          if (skuExist) {
            if (uploadedImages.length > 0) {
              await Product.deleteImages(uploadedImages.map(img => img.publicId));
            }
            return res.json({ error: "SKU already exists" });
          }
        }

        let primaryImg = uploadedImages.find(img => img.isPrimary);
        if (!primaryImg && uploadedImages.length > 0) {
          uploadedImages[0].isPrimary = true;
          primaryImg = uploadedImages[0];
        }

        let newProduct = new productModel({
          image: primaryImg ? {
            publicId: primaryImg.publicId,
            secureUrl: primaryImg.secureUrl,
            alt: primaryImg.alt
          } : null,
          images: uploadedImages,
          pName,
          pDescription,
          pPrice: Number(pPrice),
          pQuantity: Number(pQuantity),
          pCategory,
          pOffer: pOffer || "0",
          pStatus,
          slug: finalSlug,
          shortDescription,
          productType,
          brandName: brandName || "Roshini’s Home Products",
          comparePrice: comparePrice ? Number(comparePrice) : undefined,
          sku,
          lowStockThreshold: lowStockThreshold ? Number(lowStockThreshold) : 10,
          productWeight,
          ingredients: safeJsonParse(ingredients, []),
          usageInstructions,
          storageInstructions,
          suitableFor: safeJsonParse(suitableFor, []),
          bestseller: bestseller === "true" || bestseller === true,
          trustBadges: safeJsonParse(trustBadges, []),
          canonicalUrl,
          ogImage,
          relatedProducts: safeJsonParse(relatedProducts, []),
          crossSellProducts: safeJsonParse(crossSellProducts, []),
          comboEligibility: comboEligibility === "true" || comboEligibility === true,
          shippingWeight: shippingWeight ? Number(shippingWeight) : undefined,
          packageDimensions: safeJsonParse(packageDimensions, {}),
          allowCoupons: allowCoupons !== "false" && allowCoupons !== false,
          limitedTimeOffer: limitedTimeOffer === "true" || limitedTimeOffer === true,
          offerExpiryDate: offerExpiryDate ? new Date(offerExpiryDate) : undefined,
          seoTitle,
          seoDescription,
          tags: safeJsonParse(tags, []),
          nutritionalInfo: safeJsonParse(nutritionalInfo, {}),
          benefits: safeJsonParse(benefits, []),
          featured: featured === "true" || featured === true,
          pVariants: safeJsonParse(pVariants, []),
          auditLog: [
            {
              action: "CREATE",
              details: `Product initially created with stock: ${pQuantity}, price: ₹${pPrice}`,
              performedBy: "Admin",
            },
          ],
        });

        let save = await newProduct.save();
        if (save) {
          return res.json({ success: "Product created successfully" });
        }
      } catch (err) {
        console.error("[ProductController] postAddProduct error:", err);
        // Clean up any successfully uploaded Cloudinary files on error
        if (uploadedImages.length > 0) {
          await Product.deleteImages(uploadedImages.map(img => img.publicId));
        }
        // Clean up local temp files that haven't been deleted
        if (images) {
          images.forEach((img) => safeUnlink(img.path));
        }
        return res.json({ error: "Error occurred while saving product: " + err.message });
      }
    }
  }

  async postEditProduct(req, res) {
    let {
      pId,
      pName,
      pDescription,
      pPrice,
      pQuantity,
      pCategory,
      pOffer,
      pStatus,
      pImages,
      slug,
      shortDescription,
      productType,
      brandName,
      comparePrice,
      sku,
      lowStockThreshold,
      productWeight,
      ingredients,
      usageInstructions,
      storageInstructions,
      suitableFor,
      bestseller,
      trustBadges,
      canonicalUrl,
      ogImage,
      relatedProducts,
      crossSellProducts,
      comboEligibility,
      shippingWeight,
      packageDimensions,
      allowCoupons,
      limitedTimeOffer,
      offerExpiryDate,
      seoTitle,
      seoDescription,
      tags,
      nutritionalInfo,
      benefits,
      featured,
      pVariants,
    } = req.body;
    let editImages = req.files;

    const safeJsonParse = (val, defaultVal = []) => {
      if (!val) return defaultVal;
      if (typeof val === "object") return val;
      try {
        return JSON.parse(val);
      } catch (e) {
        return defaultVal;
      }
    };

    if (!pId) {
      return res.json({ error: "Product ID is required" });
    }

    try {
      const existingProduct = await productModel.findById(pId);
      if (!existingProduct) {
        return res.json({ error: "Product not found" });
      }

      // Check unique SKU
      if (sku && sku !== existingProduct.sku) {
        let skuExist = await productModel.findOne({ sku });
        if (skuExist) {
          return res.json({ error: "SKU already exists on another product" });
        }
      }

      // Check unique Slug
      let finalSlug = slug;
      if (slug && slug !== existingProduct.slug) {
        let slugExist = await productModel.findOne({ slug });
        if (slugExist) {
          finalSlug = `${slug}-${Date.now()}`;
        }
      }

      let auditEntries = [];
      if (Number(pPrice) !== existingProduct.pPrice) {
        auditEntries.push({
          action: "PRICE_CHANGE",
          details: `Price modified from ₹${existingProduct.pPrice} to ₹${pPrice}`,
          performedBy: "Admin",
        });
      }
      if (Number(pQuantity) !== existingProduct.pQuantity) {
        auditEntries.push({
          action: "STOCK_CHANGE",
          details: `Stock modified from ${existingProduct.pQuantity} to ${pQuantity}`,
          performedBy: "Admin",
        });
      }
      if (pStatus !== existingProduct.pStatus) {
        auditEntries.push({
          action: "STATUS_CHANGE",
          details: `Status modified from ${existingProduct.pStatus} to ${pStatus}`,
          performedBy: "Admin",
        });
      }

      let editData = {
        pName,
        pDescription,
        pPrice: Number(pPrice),
        pQuantity: Number(pQuantity),
        pCategory,
        pOffer: pOffer || "0",
        pStatus,
        slug: finalSlug || existingProduct.slug,
        shortDescription,
        productType,
        brandName: brandName || "Roshini’s Home Products",
        comparePrice: comparePrice ? Number(comparePrice) : undefined,
        // sku is unique-indexed — never overwrite it with a blank value (e.g. from a
        // caller that only sent a partial product), or the next product saved the
        // same way collides on the unique index. Falls back to the existing value,
        // same pattern already used for slug above.
        sku: sku || existingProduct.sku,
        lowStockThreshold: lowStockThreshold ? Number(lowStockThreshold) : 10,
        productWeight,
        ingredients: safeJsonParse(ingredients, []),
        usageInstructions,
        storageInstructions,
        suitableFor: safeJsonParse(suitableFor, []),
        bestseller: bestseller === "true" || bestseller === true,
        trustBadges: safeJsonParse(trustBadges, []),
        canonicalUrl,
        ogImage,
        relatedProducts: safeJsonParse(relatedProducts, []),
        crossSellProducts: safeJsonParse(crossSellProducts, []),
        comboEligibility: comboEligibility === "true" || comboEligibility === true,
        shippingWeight: shippingWeight ? Number(shippingWeight) : undefined,
        packageDimensions: safeJsonParse(packageDimensions, {}),
        allowCoupons: allowCoupons !== "false" && allowCoupons !== false,
        limitedTimeOffer: limitedTimeOffer === "true" || limitedTimeOffer === true,
        offerExpiryDate: offerExpiryDate ? new Date(offerExpiryDate) : undefined,
        seoTitle,
        seoDescription,
        tags: safeJsonParse(tags, []),
        nutritionalInfo: safeJsonParse(nutritionalInfo, {}),
        benefits: safeJsonParse(benefits, []),
        featured: featured === "true" || featured === true,
        pVariants: safeJsonParse(pVariants, []),
      };

      let imagesMetadata = safeJsonParse(req.body.imagesMetadata, null);

      if (imagesMetadata !== null) {
        // Enforce gallery limit (max 10 images)
        if (imagesMetadata.length > 10) {
          if (editImages) editImages.forEach((img) => safeUnlink(img.path));
          return res.status(400).json({ error: "Maximum 10 images allowed per product" });
        }

        let uploadedImages = [];
        try {
          if (editImages && editImages.length > 0) {
            const uploadPromises = editImages.map(async (img) => {
              const uploaded = await uploadImage(img, "products");
              safeUnlink(img.path);
              return {
                publicId: uploaded.publicId,
                secureUrl: uploaded.secureUrl,
              };
            });
            uploadedImages = await Promise.all(uploadPromises);
          }
        } catch (uploadErr) {
          console.error("[ProductController] Error uploading edit images:", uploadErr);
          if (uploadedImages.length > 0) {
            await Product.deleteImages(uploadedImages.map(img => img.publicId));
          }
          if (editImages) {
            editImages.forEach((img) => safeUnlink(img.path));
          }
          if (res.headersSent) return;
          return res.status(500).json({ error: "Failed to upload product images: " + uploadErr.message });
        }

        // Reconstruct the new images array
        let finalImages = [];
        for (const meta of imagesMetadata) {
          if (meta.publicId) {
            // Existing image. Make sure it belonged to the product
            const existing = (existingProduct.images || []).find(img => img.publicId === meta.publicId);
            if (existing) {
              finalImages.push({
                publicId: existing.publicId,
                secureUrl: existing.secureUrl,
                alt: meta.alt !== undefined ? meta.alt : existing.alt,
                isPrimary: !!meta.isPrimary,
              });
            }
          } else if (meta.fileIndex !== undefined && uploadedImages[meta.fileIndex]) {
            // Newly uploaded image
            const uploaded = uploadedImages[meta.fileIndex];
            finalImages.push({
              publicId: uploaded.publicId,
              secureUrl: uploaded.secureUrl,
              alt: meta.alt || pName || existingProduct.pName,
              isPrimary: !!meta.isPrimary,
            });
          }
        }

        // Determine which old images were deleted to clean up Cloudinary
        const newPublicIds = new Set(finalImages.map(img => img.publicId));
        const deletedPublicIds = [];
        if (existingProduct.images) {
          for (const img of existingProduct.images) {
            if (img.publicId && !newPublicIds.has(img.publicId)) {
              deletedPublicIds.push(img.publicId);
            }
          }
        }

        if (deletedPublicIds.length > 0) {
          await Product.deleteImages(deletedPublicIds);
        }

        // Set primary image
        let primaryImg = finalImages.find(img => img.isPrimary);
        if (!primaryImg && finalImages.length > 0) {
          finalImages[0].isPrimary = true;
          primaryImg = finalImages[0];
        }

        editData.images = finalImages;
        editData.image = primaryImg ? {
          publicId: primaryImg.publicId,
          secureUrl: primaryImg.secureUrl,
          alt: primaryImg.alt
        } : null;
      } else if (editImages && editImages.length > 0) {
        // Fallback for older API clients that don't pass imagesMetadata
        if (editImages.length > 10) {
          editImages.forEach((img) => safeUnlink(img.path));
          if (res.headersSent) return;
          return res.status(400).json({ error: "Maximum 10 images allowed per product" });
        }

        let uploadedImages = [];
        try {
          const uploadPromises = editImages.map(async (img) => {
            const uploaded = await uploadImage(img, "products");
            safeUnlink(img.path);
            return {
              publicId: uploaded.publicId,
              secureUrl: uploaded.secureUrl,
              alt: pName || existingProduct.pName,
            };
          });
          const results = await Promise.all(uploadPromises);
          if (results.length > 0) {
            results[0].isPrimary = true;
          }
          uploadedImages = results;

          editData.image = uploadedImages.length > 0 ? {
            publicId: uploadedImages[0].publicId,
            secureUrl: uploadedImages[0].secureUrl,
            alt: pName || existingProduct.pName
          } : null;
          editData.images = uploadedImages;

          // Delete old images from Cloudinary to prevent orphans
          if (existingProduct.images && existingProduct.images.length > 0) {
            const oldIds = existingProduct.images.map(img => img.publicId).filter(Boolean);
            if (oldIds.length > 0) {
              await Product.deleteImages(oldIds);
            }
          }
        } catch (uploadErr) {
          console.error("[ProductController] Error uploading edit images:", uploadErr);
          if (uploadedImages.length > 0) {
            await Product.deleteImages(uploadedImages.map(img => img.publicId));
          }
          if (editImages) {
            editImages.forEach((img) => safeUnlink(img.path));
          }
          if (res.headersSent) return;
          return res.status(500).json({ error: "Failed to upload product images: " + uploadErr.message });
        }
      }

      let updatePayload = {
        $set: editData,
      };
      if (auditEntries.length > 0) {
        updatePayload.$push = { auditLog: { $each: auditEntries } };
      }

      let updatedProduct = await productModel.findByIdAndUpdate(
        pId,
        updatePayload,
        { new: true }
      );

      if (res.headersSent) return;

      if (updatedProduct) {
        return res.json({ success: "Product edited successfully" });
      }
      return res.json({ error: "Product not found during update" });
    } catch (err) {
      console.error("[ProductController] postEditProduct error:", err);
      if (editImages) {
        editImages.forEach((img) => safeUnlink(img.path));
      }
      if (res.headersSent) return;
      return res.json({ error: "Error updating product details: " + err.message });
    }
  }

  async getDeleteProduct(req, res) {
    let { pId } = req.body;
    if (!pId) {
      return res.json({ error: "Product ID is required" });
    } else {
      try {
        let deleteProduct = await productModel.findByIdAndUpdate(pId, {
          isDeleted: true,
          $push: {
            auditLog: {
              action: "DELETE",
              details: "Product soft deleted.",
              performedBy: "Admin",
            },
          },
        });
        if (deleteProduct) {
          return res.json({ success: "Product deleted successfully" });
        }
      } catch (err) {
        console.error("[ProductController] getDeleteProduct error:", err);
      }
    }
  }

  async postRestoreProduct(req, res) {
    let { pId } = req.body;
    if (!pId) {
      return res.json({ error: "Product ID is required" });
    } else {
      try {
        let restoreProduct = await productModel.findByIdAndUpdate(pId, {
          isDeleted: false,
          $push: {
            auditLog: {
              action: "RESTORE",
              details: "Product restored from soft delete.",
              performedBy: "Admin",
            },
          },
        });
        if (restoreProduct) {
          return res.json({ success: "Product restored successfully" });
        }
      } catch (err) {
        console.error("[ProductController] postRestoreProduct error:", err);
      }
    }
  }

  async patchProductStatus(req, res) {
    const { id } = req.params;
    const { pStatus } = req.body;
    const ALLOWED_STATUSES = ["Active", "Draft", "Out of Stock", "Disabled"];

    if (!ALLOWED_STATUSES.includes(pStatus)) {
      return res.status(400).json({ error: "Invalid status value" });
    }

    try {
      const existingProduct = await productModel.findById(id);
      if (!existingProduct) {
        return res.status(404).json({ error: "Product not found" });
      }

      const updated = await productModel.findByIdAndUpdate(
        id,
        {
          pStatus,
          $push: {
            auditLog: {
              action: "STATUS_CHANGE",
              details: `Status modified from ${existingProduct.pStatus} to ${pStatus}`,
              performedBy: "Admin",
            },
          },
        },
        { new: true }
      );

      return res.json({ success: "Product status updated successfully", product: updated });
    } catch (err) {
      logger.error({ err }, "patchProductStatus error");
      return res.status(500).json({ error: "Internal server error" });
    }
  }

  async getSingleProduct(req, res) {
    let { pId } = req.body;
    if (!pId) {
      return res.json({ error: "All filled must be required" });
    } else {
      try {
        let singleProduct = await productModel
          .findById(pId)
          .populate("pCategory", "cName")
          .populate("pRatingsReviews.user", "name email userImage");
        if (singleProduct) {
          return res.json({ Product: singleProduct });
        }
      } catch (err) {
        console.error("[ProductController] getSingleProduct error:", err);
      }
    }
  }

  async getProductByCategory(req, res) {
    let { catId } = req.body;
    if (!catId) {
      return res.json({ error: "All filled must be required" });
    } else {
      try {
        let products = await productModel
          .find({ pCategory: catId })
          .populate("pCategory", "cName");
        if (products) {
          return res.json({ Products: products });
        }
      } catch (err) {
        return res.json({ error: "Search product wrong" });
      }
    }
  }

  async getProductByPrice(req, res) {
    let { price } = req.body;
    if (!price) {
      return res.json({ error: "All filled must be required" });
    } else {
      try {
        let products = await productModel
          .find({ pPrice: { $lt: price } })
          .populate("pCategory", "cName")
          .sort({ pPrice: -1 });
        if (products) {
          return res.json({ Products: products });
        }
      } catch (err) {
        return res.json({ error: "Filter product wrong" });
      }
    }
  }

  async getWishProduct(req, res) {
    let { productArray } = req.body;
    if (!productArray) {
      return res.json({ error: "All filled must be required" });
    } else {
      try {
        let wishProducts = await productModel.find({
          _id: { $in: productArray },
        });
        if (wishProducts) {
          return res.json({ Products: wishProducts });
        }
      } catch (err) {
        return res.json({ error: "Filter product wrong" });
      }
    }
  }

  async getCartProduct(req, res) {
    let { productArray } = req.body;
    if (!productArray) {
      return res.json({ error: "All filled must be required" });
    } else {
      try {
        let cartProducts = await productModel.find({
          _id: { $in: productArray },
        });
        if (cartProducts) {
          return res.json({ Products: cartProducts });
        }
      } catch (err) {
        return res.json({ error: "Cart product wrong" });
      }
    }
  }

  async postAddReview(req, res) {
    const { pId, rating, review, title } = req.body;
    const uId = req.userDetails && req.userDetails._id;
    if (!pId || !rating || !review || !uId) {
      return res.status(400).json({ error: "Rating and review are required" });
    }

    try {
      const product = await productModel.findById(pId);
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }

      const alreadyReviewed = product.pRatingsReviews.some(
        (item) => item.user && item.user.toString() === uId.toString()
      );
      if (alreadyReviewed) {
        return res.status(409).json({ error: "You have already reviewed this product" });
      }

      product.pRatingsReviews.push({
        review,
        title,
        user: uId,
        rating: String(rating),
      });

      product.reviewCount = product.pRatingsReviews.length;
      const avgRating =
        product.pRatingsReviews.reduce((sum, r) => sum + Number(r.rating || 0), 0) /
        product.pRatingsReviews.length;
      product.rating = Math.round(avgRating * 10) / 10;

      await product.save();
      return res.json({ success: "Thanks for your review" });
    } catch (err) {
      console.error("[ProductController] postAddReview error:", err);
      return res.status(500).json({ error: "Failed to submit review" });
    }
  }

  async getProductBySlug(req, res) {
    try {
      const product = await productModel.findOne({ slug: req.params.slug, pStatus: "Active" })
        .select("pName pDescription pPrice pQuantity pCategory images pVariants slug nutritionalInfo benefits usageInstructions storageInstructions suitableFor brandName comparePrice seoTitle seoDescription pRatingsReviews rating reviewCount")
        .populate("pCategory", "_id cName")
        .populate("pRatingsReviews.user", "name");
      if (!product) return res.status(404).json({ error: "Product not found" });
      return res.json({ product });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  async getRelatedProducts(req, res) {
    try {
      const product = await productModel.findById(req.params.id);
      if (!product) return res.status(404).json({ error: "Product not found" });
      const related = await productModel.find({
        pCategory: product.pCategory,
        _id: { $ne: product._id },
        pStatus: "Active"
      })
      .select("pName pPrice images pVariants slug comparePrice")
      .limit(4);
      return res.json({ related });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  async deleteReview(req, res) {
    const { rId, pId } = req.body;
    const uId = req.userDetails && req.userDetails._id;
    if (!rId || !pId || !uId) {
      return res.status(400).json({ error: "Product ID and review ID are required" });
    }

    try {
      const product = await productModel.findById(pId);
      if (!product) return res.status(404).json({ error: "Product not found" });

      const reviewDoc = product.pRatingsReviews.id(rId);
      if (!reviewDoc) return res.status(404).json({ error: "Review not found" });

      const isOwner = reviewDoc.user && reviewDoc.user.toString() === uId.toString();
      if (!isOwner) {
        return res.status(403).json({ error: "You can only delete your own review" });
      }

      reviewDoc.deleteOne();
      product.reviewCount = product.pRatingsReviews.length;
      product.rating = product.pRatingsReviews.length
        ? Math.round(
            (product.pRatingsReviews.reduce((sum, r) => sum + Number(r.rating || 0), 0) /
              product.pRatingsReviews.length) *
              10
          ) / 10
        : 0;

      await product.save();
      return res.json({ success: "Your review is deleted" });
    } catch (err) {
      console.error("[ProductController] deleteReview error:", err);
      return res.status(500).json({ error: "Failed to delete review" });
    }
  }
}

const productController = new Product();
module.exports = productController;
