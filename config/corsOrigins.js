const PRODUCTION_ALLOWED_ORIGINS = [
  "https://sri-gayathri-fancy-religious.netlify.app",
  "https://www.srigayathrireligious.com",
  "https://srigayathrireligious.com",
  "http://localhost:3000",
];

// Strict Netlify Deploy Preview origin allowlist scoped strictly to our official store site.
const NETLIFY_DEPLOY_PREVIEW_ORIGIN_REGEX =
  /^https:\/\/deploy-preview-\d+--sri-gayathri-fancy-religious\.netlify\.app$/;

const isDeployPreviewOriginsEnabled = () => {
  if (process.env.STAGING_STRICT_CORS === "true") return false;
  return (
    String(process.env.ALLOW_NETLIFY_DEPLOY_PREVIEWS || "true")
      .trim()
      .toLowerCase() !== "false"
  );
};

/**
 * Returns the active exact CORS / CSRF origin allowlist for the current environment.
 */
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

/**
 * Validates whether a request Origin is permitted by CORS and cookie-CSRF protections.
 */
const isAllowedOrigin = (origin) => {
  if (typeof origin !== "string" || !origin.trim()) return false;
  let normalizedOrigin;
  try {
    normalizedOrigin = new URL(origin).origin;
  } catch {
    return false;
  }
  if (!normalizedOrigin || normalizedOrigin === "null") return false;
  if (getAllowedOrigins().has(normalizedOrigin)) {
    return true;
  }
  if (
    isDeployPreviewOriginsEnabled() &&
    NETLIFY_DEPLOY_PREVIEW_ORIGIN_REGEX.test(normalizedOrigin)
  ) {
    return true;
  }
  return false;
};

module.exports = {
  getAllowedOrigins,
  isAllowedOrigin,
  isDeployPreviewOriginsEnabled,
  NETLIFY_DEPLOY_PREVIEW_ORIGIN_REGEX,
  PRODUCTION_ALLOWED_ORIGINS,
};
