const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { getAllowedOrigins } = require("../config/corsOrigins");

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const getRequestOrigin = (req) => {
  const originHeader = req.headers?.origin;
  if (typeof originHeader === "string" && originHeader.trim()) {
    try {
      return new URL(originHeader).origin;
    } catch {
      return null;
    }
  }
  const refererHeader = req.headers?.referer;
  if (typeof refererHeader === "string" && refererHeader.trim()) {
    try {
      return new URL(refererHeader).origin;
    } catch {
      return null;
    }
  }
  return null;
};

module.exports = async (req, res, next) => {
  try {
    const authHeader = req.headers?.authorization;
    const bearerToken =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.split(" ")[1]
        : null;
    const cookieToken = req.cookies?.token || null;
    const token = bearerToken || cookieToken;

    if (!token || token === "authenticated") {
      return res.status(401).json({ message: "Not authorized, token missing" });
    }

    // Cookie-only authentication on state-changing routes requires a verified allowlisted Origin/Referer.
    if (!bearerToken && cookieToken && !SAFE_HTTP_METHODS.has(String(req.method || "").toUpperCase())) {
      const requestOrigin = getRequestOrigin(req);
      if (!requestOrigin || !getAllowedOrigins().has(requestOrigin)) {
        return res.status(403).json({ message: "Cross-site request blocked" });
      }
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    } catch (err) {
      return res.status(401).json({ message: "Invalid or expired token" });
    }

    if (!decoded || !decoded.id) {
      return res.status(401).json({ message: "Invalid or expired token" });
    }

    const user = await User.findById(decoded.id).select("-password");
    if (!user) {
      return res.status(401).json({ message: "User not found" });
    }

    req.user = user;
    next();

  } catch (err) {
    console.error("Auth Middleware Error:", err.message);
    return res.status(401).json({ message: "Not authorized" });
  }
};
