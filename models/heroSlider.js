const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

const heroSliderSchema = new mongoose.Schema(
  {
    title: { type: String },
    subtitle: { type: String },
    description: { type: String },
    
    // Solid color background (replaces uploading a background photo) — a
    // flat brand-color fill behind the slide content/product card.
    backgroundColor: { type: String, default: "#4A2618" },

    desktopImage: {
      publicId: { type: String, default: null },
      secureUrl: { type: String, default: null },
      alt: { type: String, default: "" }
    },
    mobileImage: {
      publicId: { type: String, default: null },
      secureUrl: { type: String, default: null },
      alt: { type: String, default: "" }
    },
    // Product photo for the on-slide product card — admin-uploaded and
    // independent of `linkedProductId`'s own catalog photo, so the admin can
    // show any image regardless of which product (if any) is linked.
    productImage: {
      publicId: { type: String, default: null },
      secureUrl: { type: String, default: null },
      alt: { type: String, default: "" }
    },

    primaryButtonText: { type: String },
    primaryButtonLink: { type: String },
    
    secondaryButtonText: { type: String },
    secondaryButtonLink: { type: String },
    
    type: {
      type: String,
      enum: ["image", "video", "achievement", "product", "promotion"],
      default: "image",
    },
    
    referenceId: { type: ObjectId }, // Can point to a Product or Achievement depending on type

    // Optional product-card link, independent of `type`/`referenceId` — any
    // slide (regardless of type) can carry a product card that links here.
    linkedProductId: { type: ObjectId, default: null },

    videoUrl: { type: String },
    
    badgeText: { type: String },
    badgeColor: { type: String, default: "#E6A817" },
    showOverlayStats: { type: Boolean, default: false },
    animationType: { type: String, default: "fade" },
    textAlignment: { type: String, default: "left", enum: ["left", "center", "right"] },
    
    status: {
      type: String,
      enum: ["draft", "published", "scheduled", "expired"],
      default: "published",
    },
    
    startDate: { type: Date },
    endDate: { type: Date },
    
    experimentId: { type: String, default: null }, // e.g., 'summer-2026-hero'
    variant: { type: String, default: null }, // e.g., 'A', 'B'

    displayOrder: { type: Number, default: 0 },
  },
  { timestamps: true }
);

heroSliderSchema.set("toJSON", { virtuals: true });
heroSliderSchema.set("toObject", { virtuals: true });

const heroSliderModel = mongoose.model("heroSliders", heroSliderSchema);
module.exports = heroSliderModel;
