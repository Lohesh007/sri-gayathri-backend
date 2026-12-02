const PRODUCTION_ALLOWED_ORIGINS = [
  "https://sri-gayathri-fancy-religious.netlify.app",
  "https://www.srigayathrireligious.com",
  "https://srigayathrireligious.com",
  "http://localhost:3000",
];

/**
 * Returns the active CORS / CSRF origin allowlist for the current environment.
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

module.exports = { getAllowedOrigins, PRODUCTION_ALLOWED_ORIGINS };
