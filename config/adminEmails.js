const DEFAULT_ADMIN_EMAILS = Object.freeze([
  "loheshwaran311@gmail.com",
  "srigayathri444@gmail.com",
  "gayathrivijaya01@gmail.com",
]);

/**
 * Returns normalized recipient/admin emails, reading ADMIN_EMAILS when set
 * and preserving the existing production list when unset.
 */
const getAdminEmails = () => {
  const raw = process.env.ADMIN_EMAILS;
  if (typeof raw !== "string" || !raw.trim()) {
    return [...DEFAULT_ADMIN_EMAILS];
  }
  const parsed = raw
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : [...DEFAULT_ADMIN_EMAILS];
};

module.exports = { getAdminEmails, DEFAULT_ADMIN_EMAILS };
