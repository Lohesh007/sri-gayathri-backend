const express = require("express");
const router = express.Router();
const HomepageSettings = require("../models/HomepageSettings");
const Product = require("../models/Product");
const Order = require("../models/Order");
const protect = require("../middleware/authMiddleware");
const isAdmin = require("../middleware/isAdmin");
const {
  HERO_MODES,
  DEFAULT_HERO_LABELS,
  ALL_CATEGORY_KEYS,
  getDefaultHomepageSettings,
  isActiveProduct,
  validateAndNormalizeHomepageInput,
  resolveHomepagePayload,
} = require("../utils/homepageResolver");

// Public endpoint: return resolved safe homepage configuration (hero slides + ordered categories + sections)
router.get("/", async (_req, res) => {
  try {
    const saved = await HomepageSettings.findOne({ key: "default" });
    const products = await Product.find({}).sort({ createdAt: -1 });
    const activeHeroMode = saved?.heroMode || "featured";
    const activePopularMode = saved?.popularMode || "auto";
    const needsOrders = activeHeroMode === "popular" || activePopularMode === "auto";
    const orders = needsOrders ? await Order.find({}) : [];

    const payload = resolveHomepagePayload(saved || getDefaultHomepageSettings(), products, orders);
    return res.json(payload);
  } catch (err) {
    console.error("Failed to fetch public homepage settings:", err);
    return res.status(500).json({ message: "Failed to load homepage settings" });
  }
});

// Admin endpoint: fetch editable settings, live resolved preview, and active catalog choices
router.get("/admin", protect, isAdmin, async (_req, res) => {
  try {
    const saved = await HomepageSettings.findOne({ key: "default" });
    const products = await Product.find({}).sort({ createdAt: -1 });
    const orders = await Order.find({});

    const { settings, resolved } = resolveHomepagePayload(
      saved || getDefaultHomepageSettings(),
      products,
      orders
    );

    const activeProducts = products
      .filter(isActiveProduct)
      .map((p) => ({
        _id: String(p._id),
        name: p.name,
        category: p.category,
        subcategory: p.subcategory || "",
        image: p.image,
        mrp: Number(p.mrp || 0),
        price: Number(p.price || 0),
        stock: Number(p.stock || 0),
        isActive: p.isActive !== false,
        createdAt: p.createdAt || null,
      }));

    return res.json({
      settings,
      resolved,
      availableModes: HERO_MODES,
      defaultHeroLabels: DEFAULT_HERO_LABELS,
      availableCategories: ALL_CATEGORY_KEYS,
      products: activeProducts,
    });
  } catch (err) {
    console.error("Failed to fetch admin homepage settings:", err);
    return res.status(500).json({ message: "Failed to load admin homepage configuration" });
  }
});

// Admin endpoint: preview proposed settings without persisting
router.post("/admin/preview", protect, isAdmin, async (req, res) => {
  try {
    const products = await Product.find({}).sort({ createdAt: -1 });
    const { error, value } = validateAndNormalizeHomepageInput(req.body, products);
    if (error) {
      return res.status(400).json({ message: error });
    }

    const needsOrders = value.heroMode === "popular" || value.popularMode === "auto";
    const orders = needsOrders ? await Order.find({}) : [];
    const { settings, resolved } = resolveHomepagePayload(value, products, orders);
    return res.json({ settings, resolved });
  } catch (err) {
    console.error("Failed to preview homepage settings:", err);
    return res.status(500).json({ message: "Failed to generate homepage preview" });
  }
});

// Admin endpoint: validate, save, and publish homepage settings to database
router.put("/admin", protect, isAdmin, async (req, res) => {
  try {
    const products = await Product.find({}).sort({ createdAt: -1 });
    const { error, value } = validateAndNormalizeHomepageInput(req.body, products);
    if (error) {
      return res.status(400).json({ message: error });
    }

    const updatedDoc = await HomepageSettings.findOneAndUpdate(
      { key: "default" },
      {
        $set: {
          key: "default",
          heroMode: value.heroMode,
          featuredProductId: value.featuredProductId,
          heroLabel: value.heroLabel,
          carouselEnabled: value.carouselEnabled,
          slideCount: value.slideCount,
          categories: value.categories,
          newArrivalsMode: value.newArrivalsMode,
          newArrivalsProductIds: value.newArrivalsProductIds,
          newArrivalsCount: value.newArrivalsCount,
          popularMode: value.popularMode,
          popularProductIds: value.popularProductIds,
          popularCount: value.popularCount,
          updatedBy: req.user._id,
        },
      },
      { upsert: true, returnDocument: "after", runValidators: true }
    );

    const needsOrders = value.heroMode === "popular" || value.popularMode === "auto";
    const orders = needsOrders ? await Order.find({}) : [];
    const { settings, resolved } = resolveHomepagePayload(updatedDoc, products, orders);

    return res.json({
      message: "Homepage settings saved and published.",
      settings,
      resolved,
    });
  } catch (err) {
    console.error("Failed to save homepage settings:", err);
    return res.status(500).json({ message: "Failed to save homepage settings" });
  }
});

// Admin endpoint: restore default homepage settings
router.post("/admin/reset", protect, isAdmin, async (req, res) => {
  try {
    const defaults = getDefaultHomepageSettings();
    const updatedDoc = await HomepageSettings.findOneAndUpdate(
      { key: "default" },
      {
        $set: {
          ...defaults,
          updatedBy: req.user._id,
        },
      },
      { upsert: true, returnDocument: "after", runValidators: true }
    );

    const products = await Product.find({}).sort({ createdAt: -1 });
    const orders = await Order.find({});
    const { settings, resolved } = resolveHomepagePayload(updatedDoc, products, orders);

    return res.json({
      message: "Homepage settings restored to defaults.",
      settings,
      resolved,
    });
  } catch (err) {
    console.error("Failed to reset homepage settings:", err);
    return res.status(500).json({ message: "Failed to reset homepage settings" });
  }
});

module.exports = router;
