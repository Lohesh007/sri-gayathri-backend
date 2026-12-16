const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const mongoose = require("mongoose");
const Product = require("../models/Product");
const protect = require("../middleware/authMiddleware");
const isAdmin = require("../middleware/isAdmin");

const ALLOWED_UPLOAD_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_UPLOAD_SIZE_BYTES = 5 * 1024 * 1024;
const CLOUDINARY_ALLOWED_FORMATS = "jpg,jpeg,png,webp";
const DEFAULT_CLOUDINARY_FOLDER = "sri-gayathri-products";
const getCloudinaryFolder = () => {
  const configured = process.env.CLOUDINARY_FOLDER;
  return typeof configured === "string" && configured.trim()
    ? configured.trim()
    : DEFAULT_CLOUDINARY_FOLDER;
};

const allowedProductFields = ["name", "category", "subcategory", "image", "images", "mrp", "price", "stock", "description"];
const SAFE_DATA_IMAGE_REGEX = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i;
const isValidImageUrl = (url) =>
  typeof url === "string" &&
  url.trim().length > 0 &&
  url.length <= 2048 &&
  (url.startsWith("https://") || SAFE_DATA_IMAGE_REGEX.test(url));

const isValidNumericField = (val, isInteger = false) => {
  if (val === null || val === undefined || typeof val === "boolean") return false;
  if (typeof val === "string" && val.trim() === "") return false;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return false;
  if (isInteger && !Number.isInteger(num)) return false;
  return true;
};

const validateProduct = (data, partial = false) => {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "Invalid product data";
  for (const key of Object.keys(data)) if (!allowedProductFields.includes(key)) return `Unsupported field: ${key}`;
  const required = ["name", "category", "subcategory", "image", "mrp", "price", "stock"];
  if (!partial && required.some((key) => data[key] === undefined || data[key] === null || data[key] === "")) return "Required product fields are missing";
  for (const key of ["name", "category", "subcategory", "image", "description"]) {
    if (data[key] !== undefined) {
      if (typeof data[key] !== "string" || data[key].length > (key === "description" ? 5000 : key === "image" ? 2048 : 250)) {
        return `Invalid ${key}`;
      }
      if (key !== "description" && !data[key].trim()) return `Invalid ${key}`;
    }
  }
  if (data.image !== undefined && !isValidImageUrl(data.image)) return "Product image must be HTTPS or a safe raster image data URL";
  if (data.images !== undefined) {
    if (!Array.isArray(data.images) || data.images.length > 10 || data.images.some((url) => !isValidImageUrl(url))) {
      return "Product images must be up to 10 valid HTTPS or safe raster image URLs";
    }
  }
  for (const key of ["mrp", "price", "stock"]) {
    if (data[key] !== undefined && !isValidNumericField(data[key], key === "stock")) return `Invalid ${key}`;
  }
  if (data.price !== undefined && data.mrp !== undefined && Number(data.price) > Number(data.mrp)) return "Price cannot exceed MRP";
  return null;
};

// Generate signed Cloudinary upload authorization (admin only)
router.post("/upload-signature", protect, isAdmin, (req, res) => {
  const { fileType, fileSize } = req.body || {};
  if (fileType !== undefined && (typeof fileType !== "string" || !ALLOWED_UPLOAD_MIME_TYPES.has(fileType))) {
    return res.status(400).json({ message: "Only JPG, PNG, and WebP images are allowed" });
  }
  if (fileSize !== undefined && (!Number.isFinite(Number(fileSize)) || Number(fileSize) <= 0 || Number(fileSize) > MAX_UPLOAD_SIZE_BYTES)) {
    return res.status(400).json({ message: "Image size must be greater than 0 and at most 5 MB" });
  }

  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_CLOUD;
  const apiKey = process.env.CLOUDINARY_API_KEY || process.env.CLOUDINARY_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET || process.env.CLOUDINARY_SECRET;
  if (!cloudName || !apiKey || !apiSecret) {
    return res.status(503).json({ message: "Image upload service is not configured on the server" });
  }

  const cloudinaryFolder = getCloudinaryFolder();
  const timestamp = Math.floor(Date.now() / 1000);
  const paramsToSign = {
    allowed_formats: CLOUDINARY_ALLOWED_FORMATS,
    folder: cloudinaryFolder,
    timestamp,
  };
  const signaturePayload = Object.keys(paramsToSign)
    .sort()
    .map((key) => `${key}=${paramsToSign[key]}`)
    .join("&");
  const signature = crypto
    .createHash("sha1")
    .update(signaturePayload + apiSecret)
    .digest("hex");

  return res.json({
    signature,
    timestamp,
    apiKey,
    cloudName,
    folder: cloudinaryFolder,
    allowed_formats: CLOUDINARY_ALLOWED_FORMATS,
  });
});

// Add product (admin only)
router.post("/add", protect, isAdmin, async (req, res) => {
  try {
    const validationError = validateProduct(req.body);
    if (validationError) return res.status(400).json({ message: validationError });
    const sanitized = {
      name: req.body.name.trim(),
      category: req.body.category.trim(),
      subcategory: req.body.subcategory.trim(),
      image: req.body.image.trim(),
      images: Array.isArray(req.body.images) ? req.body.images.map((u) => u.trim()) : [],
      mrp: Number(req.body.mrp),
      price: Number(req.body.price),
      stock: Number(req.body.stock),
      description: typeof req.body.description === "string" ? req.body.description.trim() : "",
    };
    const product = new Product(sanitized);
    await product.save();
    res.status(201).json({ message: "Product added", product });
  } catch (err) {
    res.status(400).json({ message: "Unable to add product" });
  }
});

// GET all products
router.get("/", async (req, res) => {
  try {
    const filter = {};
    if (typeof req.query.category === "string" && req.query.category.trim()) filter.category = req.query.category.trim();
    if (typeof req.query.subcategory === "string" && req.query.subcategory.trim()) filter.subcategory = req.query.subcategory.trim();
    const products = await Product.find(filter).sort({ createdAt: -1 });
    res.json(products);
  } catch (err) {
    res.status(500).json({ message: "Failed to load products" });
  }
});

// Delete product (admin only)
router.delete("/:id", protect, isAdmin, async (req, res) => {
  try {
    const deleted = await Product.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: "Product not found" });
    res.json({ message: "Product deleted" });
  } catch (err) {
    res.status(400).json({ message: "Invalid product ID" });
  }
});

// Update product (admin only; allowlisted fields)
router.put("/:id", protect, isAdmin, async (req, res) => {
  try {
    const validationError = validateProduct(req.body, true);
    if (validationError) return res.status(400).json({ message: validationError });
    const existing = await Product.findById(req.params.id);
    if (!existing) return res.status(404).json({ message: "Product not found" });
    const nextPrice = req.body.price !== undefined ? Number(req.body.price) : existing.price;
    const nextMrp = req.body.mrp !== undefined ? Number(req.body.mrp) : existing.mrp;
    if (nextPrice > nextMrp) return res.status(400).json({ message: "Price cannot exceed MRP" });

    const updates = {};
    for (const key of Object.keys(req.body)) {
      if (["mrp", "price", "stock"].includes(key)) updates[key] = Number(req.body[key]);
      else if (key === "images") updates[key] = req.body[key].map((u) => u.trim());
      else updates[key] = req.body[key].trim();
    }

    const updated = await Product.findByIdAndUpdate(req.params.id, { $set: updates }, { returnDocument: "after", runValidators: true });
    if (!updated) return res.status(404).json({ message: "Product not found" });
    res.json({ message: "Product updated", updated });
  } catch (err) {
    res.status(400).json({ message: "Unable to update product" });
  }
});

// Get single product by ID
router.get("/:id", async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: "Product not found" });
    res.json(product);
  } catch (error) {
    res.status(400).json({ message: "Invalid product ID" });
  }
});

const validateReviewInput = (rating, comment) => {
  const numRating = Number(rating);
  if (
    !Number.isInteger(numRating) ||
    numRating < 1 ||
    numRating > 5 ||
    typeof comment !== "string" ||
    !comment.trim() ||
    comment.trim().length > 1000
  ) {
    return { error: "Rating must be 1–5 and comment must be 1–1000 characters" };
  }
  return { rating: numRating, comment: comment.trim() };
};

const recalculateProductRating = (product) => {
  const reviews = Array.isArray(product.reviews) ? product.reviews : [];
  product.numReviews = reviews.length;
  product.rating =
    reviews.length > 0
      ? Number(
          (
            reviews.reduce((acc, item) => acc + (Number(item.rating) || 0), 0) /
            reviews.length
          ).toFixed(2)
        )
      : 0;
};

// Submit product review (protected)
router.post("/:id/reviews", protect, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) {
      return res.status(400).json({ message: "Invalid product ID" });
    }
    const { error, rating, comment } = validateReviewInput(req.body?.rating, req.body?.comment);
    if (error) {
      return res.status(400).json({ message: error });
    }
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: "Product not found" });
    const alreadyReviewed = product.reviews.find((r) => String(r.user) === String(req.user._id));
    if (alreadyReviewed) return res.status(400).json({ message: "Product already reviewed" });

    product.reviews.push({
      name: req.user.username,
      rating,
      comment,
      user: req.user._id,
    });
    recalculateProductRating(product);
    await product.save();
    res.status(201).json({ message: "Review added", product });
  } catch (err) {
    res.status(500).json({ message: "Failed to submit review" });
  }
});

// Edit own product review (protected, strict owner check via JWT req.user._id)
router.put("/:id/reviews/:reviewId", protect, async (req, res) => {
  try {
    const { id, reviewId } = req.params;
    if (
      !mongoose.Types.ObjectId.isValid(String(id)) ||
      !mongoose.Types.ObjectId.isValid(String(reviewId))
    ) {
      return res.status(400).json({ message: "Invalid product or review ID" });
    }

    const { error, rating, comment } = validateReviewInput(req.body?.rating, req.body?.comment);
    if (error) {
      return res.status(400).json({ message: error });
    }

    const product = await Product.findById(id);
    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    const review = (product.reviews || []).find((r) => String(r._id) === String(reviewId));
    if (!review) {
      return res.status(404).json({ message: "Review not found" });
    }

    if (!review.user || String(review.user) !== String(req.user._id)) {
      return res.status(403).json({ message: "You are not authorized to edit this review" });
    }

    review.rating = rating;
    review.comment = comment;
    if (req.user.username) {
      review.name = req.user.username;
    }
    review.updatedAt = new Date();

    recalculateProductRating(product);
    await product.save();

    return res.json({
      message: "Review updated successfully",
      product,
      review,
    });
  } catch (err) {
    console.error("Update review error:", err);
    return res.status(500).json({ message: "Failed to update review" });
  }
});

// Delete own product review (protected, strict owner check via JWT req.user._id)
router.delete("/:id/reviews/:reviewId", protect, async (req, res) => {
  try {
    const { id, reviewId } = req.params;
    if (
      !mongoose.Types.ObjectId.isValid(String(id)) ||
      !mongoose.Types.ObjectId.isValid(String(reviewId))
    ) {
      return res.status(400).json({ message: "Invalid product or review ID" });
    }

    const product = await Product.findById(id);
    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    const reviews = product.reviews || [];
    const reviewIndex = reviews.findIndex((r) => String(r._id) === String(reviewId));
    if (reviewIndex === -1) {
      return res.status(404).json({ message: "Review not found" });
    }

    const targetReview = reviews[reviewIndex];
    if (!targetReview.user || String(targetReview.user) !== String(req.user._id)) {
      return res.status(403).json({ message: "You are not authorized to delete this review" });
    }

    reviews.splice(reviewIndex, 1);
    recalculateProductRating(product);
    await product.save();

    return res.json({
      message: "Review deleted successfully",
      product,
      deletedReviewId: String(reviewId),
    });
  } catch (err) {
    console.error("Delete review error:", err);
    return res.status(500).json({ message: "Failed to delete review" });
  }
});

module.exports = router;
