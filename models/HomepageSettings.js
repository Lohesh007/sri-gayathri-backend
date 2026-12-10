const mongoose = require("mongoose");

const homepageCategorySchema = new mongoose.Schema(
  {
    category: { type: String, required: true, trim: true },
    visible: { type: Boolean, default: true },
    order: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const homepageSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: "default",
    },
    heroMode: {
      type: String,
      enum: ["featured", "new_arrivals", "popular"],
      default: "featured",
    },
    featuredProductId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      default: null,
    },
    heroLabel: {
      type: String,
      default: "Featured Product",
      trim: true,
      maxlength: 60,
    },
    carouselEnabled: {
      type: Boolean,
      default: true,
    },
    slideCount: {
      type: Number,
      default: 6,
      min: 1,
      max: 10,
    },
    categories: {
      type: [homepageCategorySchema],
      default: [],
    },
    newArrivalsMode: {
      type: String,
      enum: ["auto", "manual"],
      default: "auto",
    },
    newArrivalsProductIds: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Product",
        },
      ],
      default: [],
    },
    newArrivalsCount: {
      type: Number,
      default: 4,
      min: 1,
      max: 12,
    },
    popularMode: {
      type: String,
      enum: ["auto", "manual"],
      default: "auto",
    },
    popularProductIds: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Product",
        },
      ],
      default: [],
    },
    popularCount: {
      type: Number,
      default: 4,
      min: 1,
      max: 12,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("HomepageSettings", homepageSettingsSchema);
