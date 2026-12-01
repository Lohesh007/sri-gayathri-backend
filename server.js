const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
if (process.env.NODE_ENV !== "test") {
  require("dotenv").config();
}
const connectDB = require("./config/db");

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

const PRODUCTION_ALLOWED_ORIGINS = [
  "https://sri-gayathri-fancy-religious.netlify.app",
  "https://www.srigayathrireligious.com",
  "https://srigayathrireligious.com",
  "http://localhost:3000",
];

const getAllowedOrigins = () => {
  const strictStaging = process.env.STAGING_STRICT_CORS === "true";
  const allowed = new Set(strictStaging ? [] : PRODUCTION_ALLOWED_ORIGINS);
  if (process.env.FRONTEND_URL) {
    try {
      allowed.add(new URL(process.env.FRONTEND_URL).origin);
    } catch {
      console.warn("FRONTEND_URL is not a valid URL; it will not be added to CORS allowlist.");
    }
  }
  return allowed;
};

app.use(cors({
  origin: (origin, callback) => callback(null, !origin || getAllowedOrigins().has(origin)),
  credentials: true,
}));
app.use(express.json({
  limit: "2mb",
  verify: (req, res, buf) => {
    const cleanPath = (req.originalUrl || "").split("?")[0];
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

if (require.main === module) {
  validateRequiredEnv();
  connectDB();
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
}

module.exports = app;
module.exports.validateRequiredEnv = validateRequiredEnv;
module.exports.getAllowedOrigins = getAllowedOrigins;
