const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
if (process.env.NODE_ENV !== "test") {
  require("dotenv").config();
}
const connectDB = require("./config/db");
const { getAllowedOrigins, isAllowedOrigin } = require("./config/corsOrigins");

const REQUIRED_ENV_VARS = [
  "MONGO_URI",
  "JWT_SECRET",
  "RAZORPAY_KEY_ID",
  "RAZORPAY_KEY_SECRET",
  "EMAIL_API_SECRET",
];

const validateRequiredEnv = () => {
  const missing = REQUIRED_ENV_VARS.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
  if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
    console.warn("RAZORPAY_WEBHOOK_SECRET is not configured; Razorpay webhooks will return 401 until set.");
  }
};

const app = express();

// Render forwards traffic through one proxy; needed for secure cookies and rate-limit client IPs.
app.set("trust proxy", 1);

app.use(helmet({
  contentSecurityPolicy: false, // CSP will be enabled after verifying all third-party script/style requirements.
}));
app.use(cookieParser());

app.use(cors({
  origin: (origin, callback) => callback(null, !origin || isAllowedOrigin(origin)),
  credentials: true,
}));
app.use(express.json({
  limit: "2mb",
  verify: (req, res, buf) => {
    const cleanPath = (req.originalUrl || req.url || "").split("?")[0].replace(/\/+$/, "").toLowerCase();
    if (cleanPath === "/api/payment/webhook") req.rawBody = Buffer.from(buf);
  },
}));

app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Invalid JSON payload" });
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ message: "Request payload too large" });
  }
  return next(err);
});

app.get("/", (req, res) => {
  res.status(200).send("Sri Gayathri API is running");
});

app.use("/api/users", require("./routes/userRoutes"));
app.use("/api/products", require("./routes/productRoutes"));
app.use("/api/cart", require("./routes/cartRoutes"));
app.use("/api/orders", require("./routes/orderRoutes"));
app.use("/api/categories", require("./routes/categoryRoutes"));
app.use("/api/payment", require("./routes/paymentRoutes"));
app.use("/api/homepage", require("./routes/homepageRoutes"));

// Centralized JSON error handler (never leaks stack traces, DB URIs, or secrets)
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const rawStatus = Number(err?.statusCode || err?.status);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
  console.error("Unhandled route error:", err?.message || err);
  return res.status(status).json({
    message: status >= 500 ? "Internal server error" : (err?.message || "Request failed"),
  });
});

if (require.main === module) {
  validateRequiredEnv();
  connectDB();
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
}

module.exports = app;
module.exports.validateRequiredEnv = validateRequiredEnv;
module.exports.getAllowedOrigins = getAllowedOrigins;
module.exports.isAllowedOrigin = isAllowedOrigin;
