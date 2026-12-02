# Security & Release Readiness Checklist — Sri Gayathri Religious

This checklist summarizes everything completed locally, what still needs your action in your accounts, and how to test and release safely without breaking the live website.

---

## 1. Security Fixes Completed Locally

### Backend (`sri-gayathri-backend` — `security-fixes` branch)
- Replaced insecure signup token handling with hashed, expiring `PendingRegistration` records.
- Added server-side price, integer quantity, and stock checks in cart, checkout, and Razorpay `create-order`.
- Fixed `/orders/place` so a valid paid payment is claimed atomically into `ProcessingPayment` before stock decrement — preventing lost payments or false `Pending` orders if stock changes or the database hiccups.
- Added automatic stock rollback, `StockIssue` / `PaymentMismatch` status recording, and urgent admin alert emails if payment succeeds when stock/amount has an issue.
- Fixed `/orders/place` so the user's cart is cleared automatically after successful checkout.
- Made `/orders/place`, `/payment/verify`, and `/payment/webhook` safely idempotent against duplicate clicks or duplicate Razorpay webhooks.
- Made customer order cancellation and admin status updates atomic so stock cannot be restored twice or added back on unpaid/`StockIssue` orders.
- Added `POST /api/products/upload-signature` (Admin-only) so Cloudinary API secrets stay on the backend and unauthorized users cannot sign uploads.
- Added HTML escaping across all email templates (`emailTemplates.js`), strict `HS256` JWT verification, NoSQL query-object input checks, profile `isAdmin` preservation, and startup environment validation (`validateRequiredEnv`).
- Removed unused vulnerable packages (`nodemailer`, `crypto`) and updated backend dependencies (`0` vulnerabilities in `npm audit`).

### Frontend (`sri-gayathri-frontend` — `security-fixes-integrated` branch)
- Fixed the CSS syntax error in `AboutContact.css` that broke `npm run build` on remote `security-fixes`.
- Integrated `main` category image files (`public/category-images/*`) and Home page updates cleanly into local `security-fixes-integrated` without losing any security fixes.
- Fixed `.gitignore` and untracked `.env` from Git locally (`git rm --cached .env`) while keeping your local `.env` file untouched on disk.
- Switched admin product image uploads in `Admin.jsx` from unsigned preset uploads to backend-authorized signed Cloudinary uploads, validating JPG/PNG/WebP and <= 5 MB for both main and additional images.
- Hardened Netlify `send-email.js` with constant-time secret comparison (`timingSafeEqual`) and email header/multi-recipient injection blocking.
- Fixed Remember Me (`localStorage` vs `sessionStorage`) session isolation, removed the hardcoded live Razorpay key fallback in `Cart.jsx`, replaced Admin's 200ms timer race with `authLoaded`, and added clear support review status display in `Orders.jsx` and `AdminOrders.jsx`.
- Removed unused `firebase` and updated `nodemailer` (`^10.6.2`), eliminating all critical and runtime dependency vulnerabilities.

---

## 2. Automated Tests Completed Locally (Mocked Services)

- **Backend syntax check (`npm run lint`):** Passed across all JS files.
- **Backend automated test suite (`npm test`):** Passed (tests registration/login/reset, admin auth, product validation, signed Cloudinary upload authorization, cart integrity, checkout/HMAC/webhook/duplicate webhooks, stock race rollback, DB failure rollback, IDOR cancel, and rate limits against in-memory mocks).
- **Frontend ESLint (`CI=true npm run lint`):** Passed with 0 errors and 0 warnings.
- **Netlify email function tests (`npm run test:functions`):** Passed (4/4 tests).
- **Frontend React tests (`CI=true npm test -- --watchAll=false`):** Passed (tests login Remember Me/`sessionStorage`, logout, Home categories & Navbar, Products 20/page & ProductDetails, Cart Razorpay checkout, Orders `StockIssue` display, and Admin invalid/valid signed uploads).
- **Frontend production build (`CI=true npm run build`):** Compiled successfully.

---

## 3. Outstanding Issues Before Production Release

1. **Credentials were exposed in older backend Git history** and in untracked local `seedProducts.js` — those passwords/keys must be rotated in your service dashboards.
2. **Unsigned Cloudinary uploads are still enabled on Cloudinary** until you switch/disable the `ecommerce_images` unsigned preset *after* deploying the new signed-upload code.
3. **Frontend `.env` removal** is staged locally (`git rm --cached .env`) — confirm `REACT_APP_RAZORPAY_KEY_ID` is set in Netlify Dashboard before pushing that removal.
4. **Staging end-to-end tests** against a real test MongoDB database and Razorpay Test Mode (`rzp_test_*`) have **not** yet been run (only mocked tests ran locally).
5. **Local changes are not yet committed or pushed** (kept local per safety rules until you review and approve).

---

## 4. Credential Rotation Checklist (Owner Action Required)

Do **not** commit real secrets to Git or paste them in chat. Rotate these in your account dashboards:

1. **MongoDB Atlas (`MONGO_URI`)**
   - *Where:* MongoDB Atlas -> Security -> Database Access.
   - *Action:* Edit database user password (and delete/rotate the credentials shown in `seedProducts.js` and old Git commits).
   - *Effect:* Old connection strings immediately stop working; Render must be updated with the new password at the same time (brief connection reset during restart).
   - *Verify old credential is inactive:* Try connecting with the old password from MongoDB Compass/CLI in a test script — it must fail authentication.

2. **JWT Secret (`JWT_SECRET`)**
   - *Where:* Render Dashboard -> Backend Service -> Environment.
   - *Action:* Replace `JWT_SECRET` with a brand-new random 32+ character string.
   - *Effect:* **All currently logged-in users (including admins) will be logged out** and must sign in again. Old password reset tokens also invalidate immediately.

3. **Gmail App Password (`EMAIL_PASS`)**
   - *Where:* Google Account -> Security -> 2-Step Verification -> App passwords.
   - *Action:* Revoke the old App Password for Sri Gayathri, generate a new 16-character App Password, and update `EMAIL_PASS` in **Netlify -> Environment variables** (and any local staging `.env`).
   - *Effect:* Old App Password stops sending mail immediately once revoked in Google Account.

4. **Email Function Shared Secret (`EMAIL_API_SECRET`)**
   - *Where:* Both **Render Backend Environment** and **Netlify Environment Variables**.
   - *Action:* Generate a new random secret and set the **exact same value** in both Render and Netlify (`EMAIL_API_SECRET`).
   - *Effect:* Backend and Netlify must match; once both redeploy, the old secret (previously visible in old Git history) is completely rejected with `403`.

5. **Razorpay API Key Secret (`RAZORPAY_KEY_SECRET`)**
   - *Where:* Razorpay Dashboard -> Live Mode -> Account & Settings -> API Keys.
   - *Action:* Regenerate Key Secret (note grace period options in Razorpay if expiring old key) and update `RAZORPAY_KEY_SECRET` on Render (and `REACT_APP_RAZORPAY_KEY_ID` on Netlify if Key ID changes).
   - *Effect:* Old API secret stops authorizing Razorpay orders/verifications once deactivated.

6. **Razorpay Webhook Secret (`RAZORPAY_WEBHOOK_SECRET`)**
   - *Where:* Razorpay Dashboard -> Account & Settings -> Webhooks AND Render Backend Environment.
   - *Action:* Set a separate strong secret on the webhook pointing to `https://<your-backend>/api/payment/webhook` and set the same `RAZORPAY_WEBHOOK_SECRET` on Render.
   - *Effect:* Ensures webhooks remain verified separately from API keys.

7. **Cloudinary API Secret (`CLOUDINARY_SECRET` / `CLOUDINARY_API_SECRET`)**
   - *Where:* Cloudinary Console -> Settings -> Access Keys.
   - *Action:* Generate a new Access Key / regenerate secret (if shared/exposed) and update `CLOUDINARY_CLOUD`, `CLOUDINARY_KEY`, `CLOUDINARY_SECRET` in Render Backend Environment.
   - *Effect:* Required for the new signed admin product image uploads.

---

## 5. Cloudinary Security Checklist

1. Ensure Render Backend Environment has:
   - `CLOUDINARY_CLOUD` (your cloud name)
   - `CLOUDINARY_KEY` (your API key)
   - `CLOUDINARY_SECRET` (your API secret — server only, NEVER in Netlify frontend!)
2. **Deploy order matters:** Deploy the updated backend and frontend **first** so `Admin.jsx` starts using signed uploads (`/api/products/upload-signature`).
3. **After confirming admin image upload works**, go to Cloudinary Console -> Settings -> Upload -> Upload presets -> edit `ecommerce_images` -> change **Signing Mode** from `Unsigned` to **`Signed`** (or disable/delete `ecommerce_images`).
4. Try an unauthenticated `curl` upload to Cloudinary without a signature — confirm Cloudinary rejects it.

---

## 6. Git History Exposure Checklist

- **Affected commits in `sri-gayathri-backend`:** `b217dc34766ec11bf9a48db5cabfe2955a21107d` and `75d3bc9d28bcea39d7556a8d0bb97624e3ad4d1d` contained `.env` (`MONGO_URI`, `PORT`, `EMAIL_USER`, `EMAIL_PASS`, `FRONTEND_URL`, `JWT_SECRET`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`).
- **Untracked local file:** `sri-gayathri-backend/seedProducts.js` contains a hardcoded MongoDB URI fallback — do **not** commit this file; remove the hardcoded credential from it locally or delete it after backing up non-secret product data.
- **Historic `sendEmail.js` / `send-email.js` commits:** Old commits before `security-fixes` contained a hardcoded fallback `EMAIL_API_SECRET`.
- **Important:** Deleting a file in a newer commit does **not** erase it from Git history. Rotating every secret above makes those historical values useless. (Optional: if your repository is/was ever public and you want a clean Git history too, rewrite history later using `git filter-repo` only after backing up.)

---

## 7. Frontend `.env` Tracking Status

- `.gitignore` has been fixed locally (`.env` rule restored).
- `.env` has been untracked locally from the Git index (`git rm --cached .env`) **without deleting** your local `.env` file.
- `.env.example` remains tracked with placeholders only.
- **Before committing/pushing:** Verify in Netlify Dashboard -> Site configuration -> Environment variables that `REACT_APP_RAZORPAY_KEY_ID` is set, so Netlify builds continue receiving the Razorpay Key ID once `.env` is no longer in Git.

---

## 8. Dependency Security Status

- **Backend:** **`0` vulnerabilities** (unused `nodemailer` & placeholder `crypto` removed; `mongoose`, `proxy-addr`, `axios`, `express-rate-limit`, etc. updated safely).
- **Frontend:** **`32` remaining vulnerabilities (`0` critical, `16` high, `7` moderate, `9` low)** after removing unused `firebase` and updating `nodemailer` to `^10.6.2`.
  - **Production runtime users:** `0` known vulnerabilities in shipped runtime dependencies (`react`, `react-dom`, `react-router-dom`, `axios`, `@emailjs/browser`, `react-toastify`, and serverless `nodemailer`).
  - **Remaining 32 issues:** Strictly inside Create React App (`react-scripts@5.0.1`) build/dev tooling (`webpack-dev-server`, `svgo`, `nth-check`, `postcss`, `workbox`). Never run `npm audit fix --force` (it downgrades `react-scripts` to `0.0.0` and breaks builds). Migrating from CRA to Vite can be scheduled later cleanly.

---

## 9. Staging Test Checklist

Follow `STAGING_TESTING_GUIDE.md` in full to test all 20 E2E scenarios against a separate staging MongoDB database and Razorpay Test Mode (`rzp_test_*`) before production release.

---

## 10. Branch Alignment Status

- **Backend:** Local `security-fixes` (`86d6405` + pending working-tree fixes) is cleanly based on `main` (`6264149`) with **no missing `main` commits**.
- **Frontend:** Remote `origin/security-fixes` was behind `origin/main` by 2 commits (`3693f46` CSS fix and `3afeba2` uploaded `public/category-images/*` + Home opacity updates).
  - A local integration branch **`security-fixes-integrated`** has been prepared with **all security fixes AND all `main` category images / Home page updates preserved**.
  - Nothing has been committed on `security-fixes-integrated` yet, and nothing has been pushed or merged.

---

## 11. Deployment Checklist (Only After Owner Approval & Staging Pass)

1. Review local diffs in both repositories and approve committing to `security-fixes` / `security-fixes-integrated`.
2. Rotate all credentials in MongoDB Atlas, Render, Netlify, Razorpay, Gmail, and Cloudinary (Section 4).
3. Ensure Netlify has `REACT_APP_RAZORPAY_KEY_ID`, `EMAIL_API_SECRET`, `EMAIL_USER`, and `EMAIL_PASS` set.
4. Ensure Render has `MONGO_URI`, `JWT_SECRET`, `FRONTEND_URL`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `EMAIL_FUNCTION_URL`, `EMAIL_API_SECRET`, `CLOUDINARY_CLOUD`, `CLOUDINARY_KEY`, `CLOUDINARY_SECRET` set.
5. Push updated branches and confirm GitHub Actions CI passes on PR #1 in both repos.
6. Run full Staging E2E checklist (`STAGING_TESTING_GUIDE.md`).
7. Merge Backend PR #1, verify Render backend health (`GET /`) and upload signature endpoint (`POST /api/products/upload-signature` returns `401` unauthenticated).
8. Merge Frontend PR #1 / aligned branch, verify Netlify build succeeds, test live Home category photos, login/cart, and admin signed product image upload.
9. Disable/switch Cloudinary unsigned upload preset `ecommerce_images` to **Signed**.

---

## 12. Rollback Plan

- Pre-audit Git backup tags/branches exist on GitHub (`origin/backup/security-audit-2026-11-25`) and current production commits (`main` `6264149` backend / `3afeba2` frontend) remain untouched.
- If a critical issue appears after deployment:
  1. In **Netlify** -> Deploys -> click **Publish deploy** on the previous working production deploy.
  2. In **Render** -> Events/Deploys -> click **Rollback** to the previous working backend deploy (keep rotated secrets active!).
  3. Or revert the merge commit on `main` using `git revert -m 1 <merge_sha>` (never roll back to pre-audit secrets).
  4. Check **Admin Orders** for any orders in `StockIssue`, `PaymentMismatch`, or `ProcessingPayment` and resolve/refund manually in Razorpay if needed.
