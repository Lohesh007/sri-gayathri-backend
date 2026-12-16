const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const axios = require("axios");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");

// Configure isolated test environment BEFORE loading app/routes (never real credentials)
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-jwt-secret-key-for-automated-suite-only";
process.env.RAZORPAY_KEY_ID = "rzp_test_mock_key_id";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_mock_key_secret";
process.env.RAZORPAY_WEBHOOK_SECRET = "test_webhook_secret_only";
process.env.EMAIL_API_SECRET = "test_email_api_secret_only";
process.env.EMAIL_FUNCTION_URL = "http://localhost:9999/.netlify/functions/send-email";
process.env.FRONTEND_URL = "https://www.srigayathrireligious.com";
process.env.CLOUDINARY_CLOUD = "mock_cloud";
process.env.CLOUDINARY_KEY = "mock_cloudinary_key";
process.env.CLOUDINARY_SECRET = "mock_cloudinary_secret_only";

const User = require("../models/User");
const PendingRegistration = require("../models/PendingRegistration");
const Product = require("../models/Product");
const Cart = require("../models/Cart");
const Order = require("../models/Order");
const WebhookEvent = require("../models/WebhookEvent");
const HomepageSettings = require("../models/HomepageSettings");
const paymentRouter = require("../routes/paymentRoutes");
const sendEmail = require("../utils/sendEmail");
const { isAllowedOrigin } = require("../config/corsOrigins");
const { calculateShippingCharge, calculateOrderPricing } = require("../utils/shippingCalculator");
const {
  classifyDeliveryZone,
  validateStateDistrict,
  estimateDeliveryFromVelankanni,
  setPincodeLookupProvider,
  clearPincodeCache,
} = require("../utils/deliveryEstimator");
const {
  upsertRefundRecord,
  updateOrderWithRetry,
  computeOrderRefundSummary,
  getRefundInitiatedSubject,
} = require("../utils/refundHelpers");
const app = require("../server");

// ---------------------------------------------------------------------------
// In-Memory Mongoose Store & Mock Infrastructure (zero production DB access)
// ---------------------------------------------------------------------------
const stores = {
  users: [],
  pending: [],
  products: [],
  carts: [],
  orders: [],
  webhookEvents: [],
  homepageSettings: [],
};

const sentEmails = [];
let emailShouldFail = false;
let emailDelayMs = 0;
let mockRazorpayOrderCounter = 1;
let mockRazorpayRefundCounter = 1;
let mockRefundImpl = null;
let mockFetchMultipleRefundImpl = null;
let mockOrderSaveFailOnce = false;
let lastRazorpayCreateOrderOpts = null;

const newOid = () => new mongoose.Types.ObjectId();
function clone(v) {
  if (v === null || typeof v !== "object") return v;
  if (v instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(v.toString());
  if (v instanceof Date) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(clone);
  const out = {};
  for (const [k, val] of Object.entries(v)) out[k] = clone(val);
  return out;
}

function matchesQuery(doc, query = {}, posCtx = {}) {
  for (const [key, cond] of Object.entries(query)) {
    if (key === "$or") {
      if (!cond.some((sub) => matchesQuery(doc, sub, posCtx))) return false;
      continue;
    }
    if (key === "$and") {
      if (!cond.every((sub) => matchesQuery(doc, sub, posCtx))) return false;
      continue;
    }
    const val = key.includes(".")
      ? key.split(".").reduce((acc, k) => (acc == null ? undefined : acc[k]), doc)
      : doc[key];
    const norm = (x) => (x instanceof mongoose.Types.ObjectId ? x.toString() : x);
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
      if ("$elemMatch" in cond) {
        if (!Array.isArray(val)) return false;
        const matchedIdx = val.findIndex((item) => matchesQuery(item, cond.$elemMatch));
        if (matchedIdx === -1) return false;
        posCtx[key] = matchedIdx;
        continue;
      }
      if ("$exists" in cond) {
        const present = val !== undefined;
        if (cond.$exists ? !present : present) return false;
      }
      if ("$ne" in cond && norm(val) === norm(cond.$ne)) return false;
      if ("$gt" in cond && !(val != null && new Date(val) > new Date(cond.$gt))) return false;
      if ("$lt" in cond && !(val != null && new Date(val) < new Date(cond.$lt))) return false;
      if ("$lte" in cond && !(val != null && new Date(val) <= new Date(cond.$lte))) return false;
      if ("$gte" in cond && !(Number(val) >= Number(cond.$gte))) return false;
      if ("$in" in cond && !cond.$in.map(norm).includes(norm(val))) return false;
      if ("$nin" in cond && cond.$nin.map(norm).includes(norm(val))) return false;
    } else if (cond === null) {
      if (val !== null && val !== undefined) return false;
    } else {
      if (norm(val) !== norm(cond)) return false;
    }
  }
  return true;
}

function makeQuery(arr, initialQuery, single = false) {
  let list = arr.filter((d) => matchesQuery(d, initialQuery));
  const q = {
    _select: null,
    sort(spec) {
      const [[field, dir]] = Object.entries(spec);
      list = [...list].sort((a, b) => (a[field] > b[field] ? dir : a[field] < b[field] ? -dir : 0));
      return q;
    },
    select(fields) {
      q._select = fields;
      return q;
    },
    populate(path, selectFields) {
      q._populate = { path, selectFields };
      return q;
    },
    async exec() {
      const wrapOne = (raw) => {
        if (!raw) return null;
        const copy = wrapDoc(raw);
        if (q._select === "-password") delete copy.password;
        if (q._populate && q._populate.path === "user") {
          const u = stores.users.find((x) => x._id.toString() === String(raw.user));
          if (u) copy.user = { _id: u._id, username: u.username, email: u.email, mobile: u.mobile };
        }
        return copy;
      };
      if (single) return wrapOne(list[0] || null);
      return list.map(wrapOne);
    },
    then(resolve, reject) {
      return q.exec().then(resolve, reject);
    },
  };
  return q;
}

function attachCartHelpers(doc) {
  if (!doc._raw || doc._storeName !== "carts") return;
  doc.items = (doc.items || []).map((item) => ({
    ...item,
    _id: item._id || newOid(),
  }));
  doc.items.id = function (id) {
    return this.find((it) => it._id.toString() === String(id)) || null;
  };
  doc.populate = async function (path) {
    if (path === "items.productId") {
      doc.items = doc.items.map((item) => {
        const prod = stores.products.find((p) => p._id.toString() === String(item.productId));
        return {
          ...item,
          productId: prod ? { _id: prod._id, stock: prod.stock, price: prod.price } : null,
        };
      });
    }
    return doc;
  };
}

function wrapDoc(raw, storeName) {
  if (!raw) return null;
  const doc = clone(raw);
  Object.defineProperty(doc, "_raw", { value: raw, enumerable: false });
  Object.defineProperty(doc, "_storeName", { value: storeName, enumerable: false });
  if (storeName === "carts") attachCartHelpers(doc);

  doc.save = async function () {
    if (storeName === "orders" && mockOrderSaveFailOnce) {
      mockOrderSaveFailOnce = false;
      throw new Error("Simulated MongoDB write failure on order.save");
    }
    if (storeName === "users" && !doc.passwordHashIsPreHashed && doc.password && !doc.password.startsWith("$2")) {
      doc.password = await bcrypt.hash(doc.password, 10);
    }
    if (storeName === "orders" && doc.razorpayPaymentId) {
      const dup = stores.orders.find(
        (o) => o._id.toString() !== doc._id.toString() && o.razorpayPaymentId === doc.razorpayPaymentId
      );
      if (dup) {
        const err = new Error("Duplicate razorpayPaymentId");
        err.code = 11000;
        throw err;
      }
    }
    if (storeName === "webhookEvents" && doc.eventId) {
      const dup = stores.webhookEvents.find(
        (w) => w._id.toString() !== doc._id.toString() && w.eventId === doc.eventId
      );
      if (dup) {
        const err = new Error("Duplicate eventId");
        err.code = 11000;
        throw err;
      }
    }
    const targetArr = stores[storeName];
    const idx = targetArr.findIndex((x) => x._id.toString() === doc._id.toString());
    const plain = { ...doc };
    if (storeName === "carts") {
      plain.items = (doc.items || []).map((it) => ({
        _id: it._id || newOid(),
        productId: it.productId && it.productId._id ? it.productId._id : it.productId,
        name: it.name,
        price: it.price,
        quantity: it.quantity,
        image: it.image,
      }));
    }
    if (idx === -1) {
      plain.__v = plain.__v ?? 0;
      targetArr.push(plain);
    } else {
      if (storeName === "orders" && (targetArr[idx].__v ?? 0) !== (doc.__v ?? 0)) {
        const vErr = new Error(`No matching document found for id "${doc._id}" version ${doc.__v ?? 0}`);
        vErr.name = "VersionError";
        throw vErr;
      }
      plain.__v = (targetArr[idx].__v ?? 0) + 1;
      targetArr[idx] = plain;
    }
    doc.__v = plain.__v;
    return doc;
  };
  return doc;
}

function installModelMocks(Model, storeName, defaultsFn = () => ({})) {
  const arr = () => stores[storeName];

  Model.find = (query = {}) => makeQuery(arr(), query, false);
  Model.findOne = (query = {}) => {
    const q = makeQuery(arr(), query, true);
    const origExec = q.exec.bind(q);
    q.exec = async () => {
      const found = arr().find((d) => matchesQuery(d, query));
      if (!found) return null;
      const doc = wrapDoc(found, storeName);
      if (q._select === "-password") delete doc.password;
      if (q._populate && q._populate.path === "user") {
        const u = stores.users.find((x) => x._id.toString() === String(found.user));
        if (u) doc.user = { _id: u._id, username: u.username, email: u.email, mobile: u.mobile };
      }
      return doc;
    };
    return q;
  };
  Model.findById = (id) => {
    if (!mongoose.Types.ObjectId.isValid(String(id))) {
      const err = new Error("Cast to ObjectId failed");
      return {
        select: () => Promise.reject(err),
        populate: () => Promise.reject(err),
        then: (_, rej) => Promise.reject(err).catch(rej),
      };
    }
    return Model.findOne({ _id: String(id) });
  };
  Model.create = async (data) => {
    const inst = new Model(data);
    await inst.save();
    return inst;
  };
  Model.deleteMany = async (query = {}) => {
    const before = arr().length;
    stores[storeName] = arr().filter((d) => !matchesQuery(d, query));
    return { deletedCount: before - arr().length };
  };
  Model.deleteOne = async (query = {}) => {
    const idx = arr().findIndex((d) => matchesQuery(d, query));
    if (idx === -1) return { deletedCount: 0 };
    arr().splice(idx, 1);
    return { deletedCount: 1 };
  };
  Model.findByIdAndDelete = async (id) => {
    if (!mongoose.Types.ObjectId.isValid(String(id))) throw new Error("Invalid ID");
    const idx = arr().findIndex((d) => d._id.toString() === String(id));
    if (idx === -1) return null;
    const [removed] = arr().splice(idx, 1);
    return wrapDoc(removed, storeName);
  };
  Model.updateOne = async (query, update) => {
    let matchedCtx = {};
    const target = arr().find((d) => {
      const ctx = {};
      if (!matchesQuery(d, query, ctx)) return false;
      matchedCtx = ctx;
      return true;
    });
    if (!target) return { matchedCount: 0, modifiedCount: 0 };
    applyUpdate(target, update, matchedCtx);
    if (storeName === "orders") {
      target.__v = (target.__v ?? 0) + 1;
    }
    return { matchedCount: 1, modifiedCount: 1 };
  };
  Model.findOneAndUpdate = async (query, update, options = {}) => {
    let matchedCtx = {};
    let target = arr().find((d) => {
      const ctx = {};
      if (!matchesQuery(d, query, ctx)) return false;
      matchedCtx = ctx;
      return true;
    });
    if (!target) {
      if (!options?.upsert) return null;
      target = { _id: newOid(), ...defaultsFn(), ...query, createdAt: new Date() };
      arr().push(target);
    }
    applyUpdate(target, update, matchedCtx);
    target.updatedAt = new Date();
    if (storeName === "orders") {
      target.__v = (target.__v ?? 0) + 1;
    }
    return wrapDoc(target, storeName);
  };
  Model.findByIdAndUpdate = async (id, update) => {
    if (!mongoose.Types.ObjectId.isValid(String(id))) throw new Error("Invalid ID");
    const target = arr().find((d) => d._id.toString() === String(id));
    if (!target) return null;
    applyUpdate(target, update);
    return wrapDoc(target, storeName);
  };

  // Override save prototype for `new Model(...)`
  Model.prototype.save = async function () {
    const plain = { _id: this._id || newOid(), ...defaultsFn(), ...this.toObject() };
    if (storeName === "users") {
      if (stores.users.some((u) => u._id.toString() !== plain._id.toString() && (u.email === plain.email || u.mobile === plain.mobile))) {
        const err = new Error("Duplicate user");
        err.code = 11000;
        throw err;
      }
      if (!this.passwordHashIsPreHashed && plain.password && !plain.password.startsWith("$2")) {
        plain.password = await bcrypt.hash(plain.password, 10);
      }
    }
    if (storeName === "orders" && plain.razorpayPaymentId) {
      const dup = stores.orders.find(
        (o) => o._id.toString() !== plain._id.toString() && o.razorpayPaymentId === plain.razorpayPaymentId
      );
      if (dup) {
        const err = new Error("Duplicate paymentId");
        err.code = 11000;
        throw err;
      }
    }
    if (storeName === "webhookEvents" && plain.eventId) {
      const dup = stores.webhookEvents.find(
        (w) => w._id.toString() !== plain._id.toString() && w.eventId === plain.eventId
      );
      if (dup) {
        const err = new Error("Duplicate eventId");
        err.code = 11000;
        throw err;
      }
    }
    plain.createdAt = plain.createdAt || new Date();
    const idx = arr().findIndex((x) => x._id.toString() === plain._id.toString());
    if (idx === -1) arr().push(plain);
    else arr()[idx] = plain;
    this._id = plain._id;
    return this;
  };
}

function resolvePositionalKey(dottedKey, posCtx = {}) {
  if (!dottedKey.includes(".$.")) return dottedKey;
  const [arrayKey, ...rest] = dottedKey.split(".$.");
  const idx = posCtx[arrayKey];
  if (idx === undefined) return dottedKey;
  return `${arrayKey}.${idx}.${rest.join(".")}`;
}

function setNestedPath(target, dottedKey, value) {
  const parts = dottedKey.split(".");
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (cur[part] == null || typeof cur[part] !== "object") cur[part] = {};
    cur = cur[part];
  }
  cur[parts[parts.length - 1]] = value;
}

function incNestedPath(target, dottedKey, delta) {
  const parts = dottedKey.split(".");
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (cur[part] == null || typeof cur[part] !== "object") cur[part] = {};
    cur = cur[part];
  }
  const last = parts[parts.length - 1];
  cur[last] = (cur[last] || 0) + delta;
}

function unsetNestedPath(target, dottedKey) {
  const parts = dottedKey.split(".");
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur == null || typeof cur !== "object") return;
    cur = cur[parts[i]];
  }
  if (cur && typeof cur === "object") {
    delete cur[parts[parts.length - 1]];
  }
}

function applyUpdate(target, update, posCtx = {}) {
  if (update.$set) {
    for (const [rawKey, v] of Object.entries(update.$set)) {
      const k = resolvePositionalKey(rawKey, posCtx);
      if (k.includes(".")) setNestedPath(target, k, clone(v));
      else target[k] = clone(v);
    }
  }
  if (update.$unset) {
    for (const rawKey of Object.keys(update.$unset)) {
      const k = resolvePositionalKey(rawKey, posCtx);
      if (k.includes(".")) unsetNestedPath(target, k);
      else delete target[k];
    }
  }
  if (update.$inc) {
    for (const [rawKey, v] of Object.entries(update.$inc)) {
      const k = resolvePositionalKey(rawKey, posCtx);
      if (k.includes(".")) incNestedPath(target, k, v);
      else target[k] = (target[k] || 0) + v;
    }
  }
}

let server;
let baseUrl;
let origAxiosPost;

before(async () => {
  installModelMocks(User, "users", () => ({ isVerified: false, isAdmin: false }));
  installModelMocks(PendingRegistration, "pending");
  installModelMocks(Product, "products", () => ({ images: [], reviews: [], rating: 0, numReviews: 0 }));
  installModelMocks(Cart, "carts", () => ({ items: [] }));
  installModelMocks(Order, "orders", () => ({ status: "Pending", refundStatus: "none", refundAmount: 0, activeRefundAttempt: null, refunds: [], createdAt: new Date() }));
  installModelMocks(WebhookEvent, "webhookEvents", () => ({ status: "received", attempts: 0, processedAt: new Date() }));
  installModelMocks(HomepageSettings, "homepageSettings", () => ({
    key: "default",
    heroMode: "featured",
    featuredProductId: null,
    heroLabel: "Featured Product",
    carouselEnabled: true,
    slideCount: 6,
    heroCards: [],
    categories: [],
    newArrivalsMode: "auto",
    newArrivalsProductIds: [],
    newArrivalsCount: 4,
    popularMode: "auto",
    popularProductIds: [],
    popularCount: 4,
    createdAt: new Date(),
    updatedAt: new Date(),
  }));

  origAxiosPost = axios.post;
  axios.post = async (url, data) => {
    if (emailDelayMs > 0) await new Promise((r) => setTimeout(r, emailDelayMs));
    if (emailShouldFail) throw new Error("Mock SMTP outage");
    sentEmails.push({ url, to: data.to, subject: data.subject, html: data.html });
    return { status: 200, data: { message: "Mock email sent" } };
  };

  paymentRouter.setRazorpayClient({
    orders: {
      create: async (opts) => {
        lastRazorpayCreateOrderOpts = opts;
        return {
          id: `order_mock_${mockRazorpayOrderCounter++}`,
          amount: opts.amount,
          currency: opts.currency,
        };
      },
    },
    payments: {
      refund: async (paymentId, opts = {}) => {
        if (mockRefundImpl) return mockRefundImpl(paymentId, opts);
        return {
          id: `rfnd_mock_${mockRazorpayRefundCounter++}`,
          entity: "refund",
          amount: opts.amount,
          currency: "INR",
          payment_id: paymentId,
          status: "pending",
          receipt: opts.receipt || null,
          notes: opts.notes || {},
          created_at: Math.floor(Date.now() / 1000),
        };
      },
      fetchMultipleRefund: async (paymentId, opts = {}) => {
        if (mockFetchMultipleRefundImpl) return mockFetchMultipleRefundImpl(paymentId, opts);
        return { entity: "collection", count: 0, items: [] };
      },
    },
  });

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  axios.post = origAxiosPost;
  paymentRouter.setRazorpayClient(null);
  setPincodeLookupProvider(null);
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  stores.users = [];
  stores.pending = [];
  stores.products = [];
  stores.carts = [];
  stores.orders = [];
  stores.webhookEvents = [];
  stores.homepageSettings = [];
  sentEmails.length = 0;
  emailShouldFail = false;
  emailDelayMs = 0;
  mockRefundImpl = null;
  mockFetchMultipleRefundImpl = null;
  mockOrderSaveFailOnce = false;
  lastRazorpayCreateOrderOpts = null;
  setPincodeLookupProvider(null);
});

async function api(method, path, { body, token, headers = {}, rawBody } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    reqHeaders["Content-Type"] = reqHeaders["Content-Type"] || "application/json";
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    reqHeaders["Content-Type"] = "application/json";
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers: reqHeaders, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* plain text */ }
  return { status: res.status, text, json, headers: res.headers };
}

function signPayment(orderId, paymentId) {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

function signWebhook(rawStr) {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(Buffer.from(rawStr, "utf8"))
    .digest("hex");
}

async function seedUser({ username = "Test User", email = "user@example.com", mobile = "9123456789", address = "12 Church St, Velankanni", password = "Password@123", isAdmin = false, isVerified = true } = {}) {
  const passwordHash = await bcrypt.hash(password, 10);
  const u = { _id: newOid(), username, email: email.toLowerCase(), mobile, address, password: passwordHash, isAdmin, isVerified };
  stores.users.push(u);
  const token = jwt.sign({ id: u._id }, process.env.JWT_SECRET, { expiresIn: "1d", algorithm: "HS256" });
  return { user: u, token };
}

function seedProduct({ name = "Wooden Rosary", category = "Rosaries", subcategory = "wood rosary", price = 150, mrp = 200, stock = 10, image = "https://res.cloudinary.com/demo/image/upload/sample.jpg" } = {}) {
  const p = { _id: newOid(), name, category, subcategory, price, mrp, stock, image, images: [image], description: "Blessed rosary", reviews: [], rating: 0, numReviews: 0, createdAt: new Date() };
  stores.products.push(p);
  return p;
}

// ---------------------------------------------------------------------------
// 1. Authentication, Registration, Password Reset & Rate Limiting
// ---------------------------------------------------------------------------
describe("Authentication & Account Security", () => {
  test("signup stores hashed password in PendingRegistration and verifies email exactly once without double hashing", async () => {
    const reg = await api("POST", "/api/users/register", {
      body: {
        username: "Mary Devotee",
        email: "Mary.Devotee@Example.com",
        mobile: "9876501234",
        address: "Beach Road, Velankanni",
        password: "StrongPass@123",
      },
    });
    assert.equal(reg.status, 200);
    assert.equal(stores.users.length, 0);
    assert.equal(stores.pending.length, 1);
    assert.notEqual(stores.pending[0].passwordHash, "StrongPass@123");
    assert.equal(stores.pending[0].email, "mary.devotee@example.com");

    // Extract verification token from outgoing verification email
    assert.equal(sentEmails.length, 1);
    const match = sentEmails[0].html.match(/\/verify-email\/([a-f0-9]{64})/);
    assert.ok(match, "Verification email must contain 64-char hex token");
    const rawToken = match[1];

    // Verify email once -> creates verified non-admin user
    const ver1 = await api("GET", `/api/users/verify-email/${rawToken}`);
    assert.equal(ver1.status, 200);
    assert.equal(stores.users.length, 1);
    assert.equal(stores.users[0].isVerified, true);
    assert.equal(stores.users[0].isAdmin, false);
    assert.equal(stores.pending.length, 0);

    // Reusing verification token fails
    const ver2 = await api("GET", `/api/users/verify-email/${rawToken}`);
    assert.equal(ver2.status, 400);

    // Login works with uppercase email (proves password was NOT double-hashed and email normalized)
    const login = await api("POST", "/api/users/login", {
      body: { credential: "MARY.DEVOTEE@EXAMPLE.COM", password: "StrongPass@123" },
    });
    assert.equal(login.status, 200);
    assert.ok(login.json.token);
  });

  test("rejects NoSQL object injection on login & missing/forged JWT tokens", async () => {
    await seedUser();
    const nosql = await api("POST", "/api/users/login", {
      body: { credential: { $ne: "" }, password: "Password@123" },
    });
    assert.equal(nosql.status, 400);

    const noTok = await api("GET", "/api/users/profile");
    assert.equal(noTok.status, 401);

    const placeholderTok = await api("GET", "/api/users/profile", { token: "authenticated" });
    assert.equal(placeholderTok.status, 401);

    // Unsigned alg:none JWT must be rejected
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ id: stores.users[0]._id })).toString("base64url");
    const algNone = await api("GET", "/api/users/profile", { token: `${header}.${payload}.` });
    assert.equal(algNone.status, 401);
  });

  test("profile update preserves isAdmin flag for admin accounts", async () => {
    const { token } = await seedUser({ email: "adm@example.com", mobile: "9999988888", isAdmin: true });
    const res = await api("PUT", "/api/users/update-profile", {
      token,
      body: { username: "Admin Updated", address: "New Shrine Road, Velankanni" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.user.isAdmin, true);
  });

  test("forgot password generates one-time reset token invalidated after password change", async () => {
    await seedUser({ email: "resetme@example.com" });
    const forgot = await api("POST", "/api/users/forgot", { body: { email: "ResetMe@Example.com" } });
    assert.equal(forgot.status, 200);
    const match = sentEmails[0].html.match(/\/reset\/([A-Za-z0-9._-]+)/);
    assert.ok(match);
    const resetToken = match[1];

    const check = await api("GET", `/api/users/reset/${resetToken}`);
    assert.equal(check.status, 200);

    const reset1 = await api("POST", `/api/users/reset/${resetToken}`, { body: { password: "NewPassword@99" } });
    assert.equal(reset1.status, 200);

    // Token cannot be reused because password hash changed
    const reset2 = await api("POST", `/api/users/reset/${resetToken}`, { body: { password: "AnotherPass@99" } });
    assert.equal(reset2.status, 400);
  });

  test("fix 2: login rememberMe=false sets session cookie without Max-Age while rememberMe=true persists 7 days", async () => {
    await seedUser({ email: "cookie-pref@example.com", mobile: "9000000084" });

    const sessLogin = await api("POST", "/api/users/login", {
      body: { credential: "cookie-pref@example.com", password: "Password@123", rememberMe: false },
    });
    assert.equal(sessLogin.status, 200);
    const sessCookie = sessLogin.headers.get("set-cookie") || "";
    assert.ok(sessCookie.includes("token="));
    assert.ok(!/Max-Age=/i.test(sessCookie));
    assert.ok(!/Expires=/i.test(sessCookie));

    const persistLogin = await api("POST", "/api/users/login", {
      body: { credential: "cookie-pref@example.com", password: "Password@123", rememberMe: true },
    });
    assert.equal(persistLogin.status, 200);
    const persistCookie = persistLogin.headers.get("set-cookie") || "";
    assert.match(persistCookie, /Max-Age=604800/i);
  });
});

// ---------------------------------------------------------------------------
// 2. Admin Authorization & Product Validation
// ---------------------------------------------------------------------------
describe("Admin Authorization & Product Validation", () => {
  test("non-admin users receive 403 on admin product and order routes", async () => {
    const { token: userToken } = await seedUser({ isAdmin: false });
    const prod = seedProduct();

    assert.equal((await api("POST", "/api/products/add", { token: userToken, body: {} })).status, 403);
    assert.equal((await api("PUT", `/api/products/${prod._id}`, { token: userToken, body: { price: 100 } })).status, 403);
    assert.equal((await api("DELETE", `/api/products/${prod._id}`, { token: userToken })).status, 403);
    assert.equal((await api("GET", "/api/orders/all", { token: userToken })).status, 403);
    assert.equal((await api("PUT", `/api/orders/status/${newOid()}`, { token: userToken, body: { status: "Shipped" } })).status, 403);
  });

  test("rejects unsupported product fields, SVG XSS URLs, empty numeric bypass, and price > mrp", async () => {
    const { token: adminToken } = await seedUser({ email: "admin1@example.com", mobile: "9111122222", isAdmin: true });
    const validBody = {
      name: "Silver Cross",
      category: "Cross",
      subcategory: "steel cross",
      image: "https://res.cloudinary.com/demo/image/upload/cross.jpg",
      images: ["https://res.cloudinary.com/demo/image/upload/cross.jpg"],
      mrp: 300,
      price: 250,
      stock: 5,
      description: "Pure cross",
    };

    // Unsupported field
    assert.equal(
      (await api("POST", "/api/products/add", { token: adminToken, body: { ...validBody, rating: 5 } })).status,
      400
    );
    // SVG XSS data URL rejected
    assert.equal(
      (await api("POST", "/api/products/add", { token: adminToken, body: { ...validBody, image: "data:image/svg+xml;base64,PHN2Zz4=" } })).status,
      400
    );
    // Valid creation succeeds
    const created = await api("POST", "/api/products/add", { token: adminToken, body: validBody });
    assert.equal(created.status, 201);
    const pid = created.json.product._id;

    // Empty string price bypass on PUT must fail (previously Number("") === 0!)
    assert.equal((await api("PUT", `/api/products/${pid}`, { token: adminToken, body: { price: "" } })).status, 400);
    // Partial update price > existing mrp must fail
    assert.equal((await api("PUT", `/api/products/${pid}`, { token: adminToken, body: { price: 999 } })).status, 400);
    // Query operator injection safely ignored (req.query.category as object)
    const getRes = await api("GET", "/api/products?category[$ne]=Cross");
    assert.equal(getRes.status, 200);
  });

  test("signed Cloudinary upload authorization enforces admin auth, file validation, and hides secret", async () => {
    const { token: userToken } = await seedUser({ email: "nonadm@example.com", mobile: "9111122233", isAdmin: false });
    const { token: adminToken } = await seedUser({ email: "admcloud@example.com", mobile: "9111122234", isAdmin: true });

    // Unauthenticated & non-admin blocked
    assert.equal((await api("POST", "/api/products/upload-signature", { body: { fileType: "image/jpeg", fileSize: 1024 } })).status, 401);
    assert.equal((await api("POST", "/api/products/upload-signature", { token: userToken, body: { fileType: "image/jpeg", fileSize: 1024 } })).status, 403);

    // Invalid MIME type & oversized upload blocked
    assert.equal((await api("POST", "/api/products/upload-signature", { token: adminToken, body: { fileType: "image/svg+xml", fileSize: 1024 } })).status, 400);
    assert.equal((await api("POST", "/api/products/upload-signature", { token: adminToken, body: { fileType: "image/png", fileSize: 6 * 1024 * 1024 } })).status, 400);

    // Valid admin request receives signed authorization matching SHA-1 Cloudinary formula without exposing secret
    const sigRes = await api("POST", "/api/products/upload-signature", {
      token: adminToken,
      body: { fileType: "image/jpeg", fileSize: 204800 },
    });
    assert.equal(sigRes.status, 200);
    assert.equal(sigRes.json.cloudName, "mock_cloud");
    assert.equal(sigRes.json.apiKey, "mock_cloudinary_key");
    assert.equal(sigRes.json.apiSecret, undefined);
    assert.equal(JSON.stringify(sigRes.json).includes("mock_cloudinary_secret_only"), false);
    const expectedSig = crypto
      .createHash("sha1")
      .update(`allowed_formats=${sigRes.json.allowed_formats}&folder=${sigRes.json.folder}&timestamp=${sigRes.json.timestamp}${process.env.CLOUDINARY_SECRET}`)
      .digest("hex");
    assert.equal(sigRes.json.signature, expectedSig);
  });
});

// ---------------------------------------------------------------------------
// 3. Cart Validation & Database Price Integrity
// ---------------------------------------------------------------------------
describe("Cart Quantity, Stock & Price Integrity", () => {
  test("cart validates integer quantities, enforces stock, ignores client prices, and refreshes stale cart prices", async () => {
    const { token } = await seedUser();
    const prod = seedProduct({ price: 250, mrp: 300, stock: 3 });

    // Invalid quantities rejected
    for (const badQty of [0, -1, 1.5, 100, true, "", 4]) {
      const r = await api("POST", "/api/cart/add", { token, body: { productId: prod._id, quantity: badQty, price: 1 } });
      assert.equal(r.status, 400, `Quantity ${String(badQty)} should be rejected`);
    }

    // Valid add stores DB price (250), ignoring tampered price (1)
    const addOk = await api("POST", "/api/cart/add", { token, body: { productId: prod._id, quantity: 2, price: 1 } });
    assert.equal(addOk.status, 200);
    assert.equal(addOk.json.cart.items[0].price, 250);

    // Price updates in DB -> GET /api/cart refreshes price to 275
    stores.products[0].price = 275;
    const cartRes = await api("GET", "/api/cart", { token });
    assert.equal(cartRes.status, 200);
    assert.equal(cartRes.json.items[0].price, 275);
  });
});

// ---------------------------------------------------------------------------
// 4. Complete Checkout, Razorpay Payment, Webhook, Idempotency & Stock Races
// ---------------------------------------------------------------------------
describe("Checkout, Payment Signature, Webhook & Reconciliation Flow", () => {
  test("full happy path: cart -> create-order (DB total) -> verify -> place -> stock decremented once -> cart cleared -> order visible", async () => {
    const { user, token } = await seedUser();
    const p1 = seedProduct({ name: "Rosary A", price: 120, mrp: 150, stock: 5 });
    const p2 = seedProduct({ name: "Cross B", price: 300, mrp: 350, stock: 2 });

    await api("POST", "/api/cart/add", { token, body: { productId: p1._id, quantity: 2 } });
    await api("POST", "/api/cart/add", { token, body: { productId: p2._id, quantity: 1 } });

    const createRes = await api("POST", "/api/payment/create-order", {
      token,
      body: { deliveryInstructions: "Call on arrival <script>alert(1)</script>" },
    });
    assert.equal(createRes.status, 200);
    assert.equal(createRes.json.subtotal, 540); // 120*2 + 300*1
    assert.equal(createRes.json.shippingCharge, 50); // < 1000 => 50
    assert.equal(createRes.json.amount, 590);

    // Even if product price changes AFTER PendingPayment snapshot, checkout uses snapshot
    stores.products[0].price = 999;

    const rzpOrderId = createRes.json.orderId;
    const rzpPaymentId = "pay_mock_happy_1";
    const sig = signPayment(rzpOrderId, rzpPaymentId);

    const verifyRes = await api("POST", "/api/payment/verify", {
      token,
      body: { razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPaymentId, razorpay_signature: sig },
    });
    assert.equal(verifyRes.status, 200);

    const place1 = await api("POST", "/api/orders/place", {
      token,
      body: { razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPaymentId, razorpay_signature: sig },
    });
    assert.equal(place1.status, 200);
    assert.equal(place1.json.order.subtotal, 540);
    assert.equal(place1.json.order.shippingCharge, 50);
    assert.equal(place1.json.order.totalAmount, 590);
    assert.equal(stores.products[0].stock, 3);
    assert.equal(stores.products[1].stock, 1);

    // Cart was cleared on server
    const cartAfter = await api("GET", "/api/cart", { token });
    assert.equal(cartAfter.json.items.length, 0);

    // Duplicate /place request is idempotent and does NOT double-decrement stock
    const place2 = await api("POST", "/api/orders/place", {
      token,
      body: { razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPaymentId, razorpay_signature: sig },
    });
    assert.equal(place2.status, 200);
    assert.equal(stores.products[0].stock, 3);
    assert.equal(stores.products[1].stock, 1);

    // Email HTML escaped product/delivery instructions
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(sentEmails.some((e) => e.to === user.email && e.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;")));

    // Order history shows Pending order
    const history = await api("GET", "/api/orders", { token });
    assert.equal(history.status, 200);
    assert.equal(history.json.length, 1);
    assert.equal(history.json[0].status, "Pending");
  });

  test("rejects invalid signatures, cross-user payment theft, and payment replay without creating paid orders", async () => {
    const { token: tokA } = await seedUser({ email: "a@example.com", mobile: "9000000001" });
    const { token: tokB } = await seedUser({ email: "b@example.com", mobile: "9000000002" });
    const prod = seedProduct({ price: 200, mrp: 250, stock: 5 });

    await api("POST", "/api/cart/add", { token: tokA, body: { productId: prod._id, quantity: 1 } });
    const orderA = await api("POST", "/api/payment/create-order", { token: tokA, body: {} });
    const rzpOrderA = orderA.json.orderId;

    // Invalid signature rejected
    const badPlace = await api("POST", "/api/orders/place", {
      token: tokA,
      body: { razorpay_order_id: rzpOrderA, razorpay_payment_id: "pay_bad", razorpay_signature: "0".repeat(64) },
    });
    assert.equal(badPlace.status, 400);
    assert.equal(stores.orders[0].status, "PendingPayment");
    assert.equal(stores.products[0].stock, 5);

    // User B cannot verify or claim User A's paid order
    const payIdA = "pay_valid_a";
    const sigA = signPayment(rzpOrderA, payIdA);
    assert.equal(
      (await api("POST", "/api/payment/verify", {
        token: tokB,
        body: { razorpay_order_id: rzpOrderA, razorpay_payment_id: payIdA, razorpay_signature: sigA },
      })).status,
      400
    );
    assert.equal(
      (await api("POST", "/api/orders/place", {
        token: tokB,
        body: { razorpay_order_id: rzpOrderA, razorpay_payment_id: payIdA, razorpay_signature: sigA },
      })).status,
      400
    );

    // User A places order A legitimately
    assert.equal(
      (await api("POST", "/api/orders/place", {
        token: tokA,
        body: { razorpay_order_id: rzpOrderA, razorpay_payment_id: payIdA, razorpay_signature: sigA },
      })).status,
      200
    );

    // Payment replay with payIdA on a NEW Razorpay order B must fail (409)
    await api("POST", "/api/cart/add", { token: tokB, body: { productId: prod._id, quantity: 1 } });
    const orderB = await api("POST", "/api/payment/create-order", { token: tokB, body: {} });
    const rzpOrderB = orderB.json.orderId;
    const replaySig = signPayment(rzpOrderB, payIdA);
    const replayRes = await api("POST", "/api/orders/place", {
      token: tokB,
      body: { razorpay_order_id: rzpOrderB, razorpay_payment_id: payIdA, razorpay_signature: replaySig },
    });
    assert.equal(replayRes.status, 409);
  });

  test("webhook verifies raw HMAC signature, processes order once, ignores duplicate webhooks, and handles mismatch/stock issues", async () => {
    const { token } = await seedUser({ email: "wh@example.com", mobile: "9000000010" });
    const p1 = seedProduct({ name: "Item 1", price: 100, mrp: 120, stock: 5 });
    await api("POST", "/api/cart/add", { token, body: { productId: p1._id, quantity: 2 } });
    const created = await api("POST", "/api/payment/create-order", { token, body: {} });
    const orderId = created.json.orderId;

    const payloadObj = {
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_wh_1", order_id: orderId, amount: 25000, currency: "INR" } } },
    };
    const rawStr = JSON.stringify(payloadObj);

    // Missing/invalid webhook signatures rejected
    assert.equal((await api("POST", "/api/payment/webhook", { rawBody: rawStr })).status, 401);
    assert.equal(
      (await api("POST", "/api/payment/webhook", { rawBody: rawStr, headers: { "x-razorpay-signature": "bad".repeat(20) } })).status,
      400
    );

    // Valid webhook succeeds once
    const wh1 = await api("POST", "/api/payment/webhook", {
      rawBody: rawStr,
      headers: { "x-razorpay-signature": signWebhook(rawStr) },
    });
    assert.equal(wh1.status, 200);
    assert.equal(stores.products[0].stock, 3);
    assert.equal(stores.orders[0].status, "Pending");

    // Duplicate webhook event does not double-decrement stock
    const wh2 = await api("POST", "/api/payment/webhook", {
      rawBody: rawStr,
      headers: { "x-razorpay-signature": signWebhook(rawStr) },
    });
    assert.equal(wh2.status, 200);
    assert.equal(wh2.text, "already processed");
    assert.equal(stores.products[0].stock, 3);
  });

  test("stock race during /place rolls back prior item decrements, preserves payment in StockIssue, and alerts admins", async () => {
    const { token } = await seedUser({ email: "race@example.com", mobile: "9000000020" });
    const p1 = seedProduct({ name: "Item First", price: 100, mrp: 150, stock: 5 });
    const p2 = seedProduct({ name: "Item Second", price: 200, mrp: 250, stock: 1 });

    await api("POST", "/api/cart/add", { token, body: { productId: p1._id, quantity: 2 } });
    await api("POST", "/api/cart/add", { token, body: { productId: p2._id, quantity: 1 } });
    const created = await api("POST", "/api/payment/create-order", { token, body: {} });
    const rzpOrderId = created.json.orderId;

    // Simulate another buyer purchasing the last unit of p2 before payment confirmation arrives
    stores.products[1].stock = 0;

    const rzpPaymentId = "pay_stock_race_1";
    const placeRes = await api("POST", "/api/orders/place", {
      token,
      body: { razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPaymentId, razorpay_signature: signPayment(rzpOrderId, rzpPaymentId) },
    });
    assert.equal(placeRes.status, 409);
    // p1 was rolled back cleanly from 3 back to 5!
    assert.equal(stores.products[0].stock, 5);
    assert.equal(stores.products[1].stock, 0);
    // Order is recorded as StockIssue with razorpayPaymentId intact (never lost in PendingPayment!)
    assert.equal(stores.orders[0].status, "StockIssue");
    assert.equal(stores.orders[0].razorpayPaymentId, rzpPaymentId);

    // Admin reconciliation email was sent
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(sentEmails.some((e) => e.subject.includes("StockIssue")));

    // Order history exposes StockIssue order to customer (not hidden)
    const history = await api("GET", "/api/orders", { token });
    assert.equal(history.json.length, 1);
    assert.equal(history.json[0].status, "StockIssue");

    // Admin cannot accidentally restore stock when cancelling a StockIssue order
    const { token: adminToken } = await seedUser({ email: "adm2@example.com", mobile: "9000000021", isAdmin: true });
    const cancelAdmin = await api("PUT", `/api/orders/status/${stores.orders[0]._id}`, {
      token: adminToken,
      body: { status: "Cancelled" },
    });
    assert.equal(cancelAdmin.status, 200);
    assert.equal(stores.products[0].stock, 5); // unchanged!
    assert.equal(stores.products[1].stock, 0); // unchanged!
  });

  test("order placement still succeeds if email delivery fails, and sendEmail rejects missing EMAIL_API_SECRET", async () => {
    const { token } = await seedUser({ email: "emailfail@example.com", mobile: "9000000030" });
    const p1 = seedProduct({ stock: 4 });
    await api("POST", "/api/cart/add", { token, body: { productId: p1._id, quantity: 1 } });
    const created = await api("POST", "/api/payment/create-order", { token, body: {} });

    emailShouldFail = true;
    const placeRes = await api("POST", "/api/orders/place", {
      token,
      body: {
        razorpay_order_id: created.json.orderId,
        razorpay_payment_id: "pay_email_fail",
        razorpay_signature: signPayment(created.json.orderId, "pay_email_fail"),
      },
    });
    assert.equal(placeRes.status, 200);
    assert.equal(stores.orders[0].status, "Pending");

    // Direct sendEmail fails safely when EMAIL_API_SECRET is missing
    const prevSecret = process.env.EMAIL_API_SECRET;
    delete process.env.EMAIL_API_SECRET;
    await assert.rejects(() => sendEmail("a@b.com", "Test", "<p>Hi</p>"), /EMAIL_API_SECRET/);
    process.env.EMAIL_API_SECRET = prevSecret;
  });

  test("order ownership (IDOR) and atomic single-restoration on cancel", async () => {
    const { token: tokA } = await seedUser({ email: "own1@example.com", mobile: "9000000041" });
    const { token: tokB } = await seedUser({ email: "own2@example.com", mobile: "9000000042" });
    const p1 = seedProduct({ stock: 5 });

    await api("POST", "/api/cart/add", { token: tokA, body: { productId: p1._id, quantity: 2 } });
    const created = await api("POST", "/api/payment/create-order", { token: tokA, body: {} });
    await api("POST", "/api/orders/place", {
      token: tokA,
      body: {
        razorpay_order_id: created.json.orderId,
        razorpay_payment_id: "pay_own_1",
        razorpay_signature: signPayment(created.json.orderId, "pay_own_1"),
      },
    });
    const orderId = stores.orders[0]._id;
    assert.equal(stores.products[0].stock, 3);

    // User B blocked from cancelling or editing shipping on User A's order
    assert.equal((await api("PUT", `/api/orders/cancel/${orderId}`, { token: tokB })).status, 403);
    assert.equal(
      (await api("PUT", `/api/orders/${orderId}/update-shipping`, {
        token: tokB,
        body: { customerName: "Evil", mobile: "9111111111", address: "Evil Street 123" },
      })).status,
      403
    );

    // Concurrent cancels restore stock ONLY ONCE
    const [c1, c2] = await Promise.all([
      api("PUT", `/api/orders/cancel/${orderId}`, { token: tokA }),
      api("PUT", `/api/orders/cancel/${orderId}`, { token: tokA }),
    ]);
    assert.equal([c1.status, c2.status].filter((s) => s === 200).length, 1);
    assert.equal(stores.products[0].stock, 5);
  });

  test("login rate limiter returns 429 after exceeding max attempts", async () => {
    await seedUser({ email: "ratelimit@example.com", mobile: "9000000050" });
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const res = await api("POST", "/api/users/login", {
        body: { credential: "ratelimit@example.com", password: "WrongPassword!" },
      });
      statuses.push(res.status);
    }
    assert.equal(statuses[5], 429);
  });

  test("webhook amount mismatch records PaymentMismatch and alerts admins; validateRequiredEnv detects missing vars", async () => {
    const { token } = await seedUser({ email: "mismatch@example.com", mobile: "9000000060" });
    const p1 = seedProduct({ price: 250, mrp: 300, stock: 3 });
    await api("POST", "/api/cart/add", { token, body: { productId: p1._id, quantity: 1 } });
    const created = await api("POST", "/api/payment/create-order", { token, body: {} });

    const payloadObj = {
      event: "order.paid",
      payload: { payment: { entity: { id: "pay_mismatch_1", order_id: created.json.orderId, amount: 100, currency: "INR" } } },
    };
    const rawStr = JSON.stringify(payloadObj);
    const wh = await api("POST", "/api/payment/webhook", {
      rawBody: rawStr,
      headers: { "x-razorpay-signature": signWebhook(rawStr) },
    });
    assert.equal(wh.status, 200);
    assert.equal(wh.text, "payment mismatch recorded");
    assert.equal(stores.orders[0].status, "PaymentMismatch");
    assert.equal(stores.products[0].stock, 3);
    assert.ok(sentEmails.some((e) => e.subject.includes("PaymentMismatch")));

    const prevJwt = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;
    assert.throws(() => app.validateRequiredEnv(), /JWT_SECRET/);
    process.env.JWT_SECRET = prevJwt;
  });

  test("database failure mid-stock-decrement rolls back prior items, avoids false Pending state, and alerts admins", async () => {
    const { token } = await seedUser({ email: "dbfail@example.com", mobile: "9000000070" });
    const p1 = seedProduct({ name: "DB Fail First", price: 100, mrp: 150, stock: 5 });
    const p2 = seedProduct({ name: "DB Fail Second", price: 200, mrp: 250, stock: 5 });

    await api("POST", "/api/cart/add", { token, body: { productId: p1._id, quantity: 2 } });
    await api("POST", "/api/cart/add", { token, body: { productId: p2._id, quantity: 1 } });
    const created = await api("POST", "/api/payment/create-order", { token, body: {} });
    const rzpOrderId = created.json.orderId;
    const payId = "pay_dbfail_1";

    const origUpdateOne = Product.updateOne;
    let callCount = 0;
    Product.updateOne = async (query, update) => {
      callCount++;
      if (callCount === 2) throw new Error("Simulated transient MongoDB write failure");
      return origUpdateOne(query, update);
    };

    try {
      const placeRes = await api("POST", "/api/orders/place", {
        token,
        body: {
          razorpay_order_id: rzpOrderId,
          razorpay_payment_id: payId,
          razorpay_signature: signPayment(rzpOrderId, payId),
        },
      });
      assert.equal(placeRes.status, 500);
      assert.ok(placeRes.json.orderId);
      assert.equal(stores.products[0].stock, 5); // rolled back!
      assert.equal(stores.orders[0].status, "StockIssue");
      assert.equal(stores.orders[0].razorpayPaymentId, payId);
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(sentEmails.some((e) => e.subject.includes("StockIssue")));
    } finally {
      Product.updateOne = origUpdateOne;
    }
  });

  test("staging safety: EXPECTED_DB_NAME verifies startup database identity without logging URI", async () => {
    const connectDB = require("../config/db");
    const prevExpected = process.env.EXPECTED_DB_NAME;
    const prevUri = process.env.MONGO_URI;
    process.env.MONGO_URI = "mongodb+srv://secret_user:secret_pass@cluster.example.net/sri_gayathri_staging";

    const logs = [];
    const errors = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args) => logs.push(args.join(" "));
    console.error = (...args) => errors.push(args.join(" "));

    let disconnectCount = 0;
    let exitCode = null;
    const mockDisconnect = async () => {
      disconnectCount++;
    };
    const mockExit = (code) => {
      exitCode = code;
    };

    try {
      // Matching DB name succeeds
      process.env.EXPECTED_DB_NAME = "sri_gayathri_staging";
      const okConn = await connectDB({
        connect: async () => ({ connection: { name: "sri_gayathri_staging", host: "cluster.example.net" } }),
        disconnect: mockDisconnect,
        exit: mockExit,
      });
      assert.equal(okConn.connection.name, "sri_gayathri_staging");
      assert.equal(exitCode, null);
      assert.equal(disconnectCount, 0);
      assert.ok(logs.some((l) => l.includes("sri_gayathri_staging")));
      assert.ok(!logs.some((l) => l.includes("secret_user") || l.includes("secret_pass")));

      // Mismatched DB name disconnects cleanly and aborts startup
      process.env.EXPECTED_DB_NAME = "sri_gayathri_staging";
      const badConn = await connectDB({
        connect: async () => ({ connection: { name: "production_db", host: "prod.example.net" } }),
        disconnect: mockDisconnect,
        exit: mockExit,
      });
      assert.equal(badConn, null);
      assert.equal(disconnectCount, 1);
      assert.equal(exitCode, 1);
      assert.ok(errors.some((e) => e.includes("does not match EXPECTED_DB_NAME")));
      assert.ok(!errors.some((e) => e.includes("secret_user") || e.includes("secret_pass")));
    } finally {
      console.log = origLog;
      console.error = origError;
      if (prevExpected === undefined) delete process.env.EXPECTED_DB_NAME;
      else process.env.EXPECTED_DB_NAME = prevExpected;
      if (prevUri === undefined) delete process.env.MONGO_URI;
      else process.env.MONGO_URI = prevUri;
    }
  });

  test("staging safety: ADMIN_EMAILS override, CLOUDINARY_FOLDER override, and STAGING_STRICT_CORS preserve defaults", async () => {
    const prevAdminEmails = process.env.ADMIN_EMAILS;
    const prevFolder = process.env.CLOUDINARY_FOLDER;
    const prevStrictCors = process.env.STAGING_STRICT_CORS;
    const prevFrontendUrl = process.env.FRONTEND_URL;

    try {
      // 1. Default ADMIN_EMAILS & CLOUDINARY_FOLDER remain intact when unset
      delete process.env.ADMIN_EMAILS;
      delete process.env.CLOUDINARY_FOLDER;
      const { getAdminEmails, DEFAULT_ADMIN_EMAILS } = require("../config/adminEmails");
      assert.deepEqual(getAdminEmails(), [...DEFAULT_ADMIN_EMAILS]);

      const { token: adminToken } = await seedUser({ email: "admin-override@example.com", mobile: "9000000080", isAdmin: true });
      const defaultSig = await api("POST", "/api/products/upload-signature", {
        token: adminToken,
        body: { fileType: "image/jpeg", fileSize: 1024 },
      });
      assert.equal(defaultSig.status, 200);
      assert.equal(defaultSig.json.folder, "sri-gayathri-products");

      // 2. CLOUDINARY_FOLDER override uses staging_products without exposing secret
      process.env.CLOUDINARY_FOLDER = "staging_products";
      const stagingSig = await api("POST", "/api/products/upload-signature", {
        token: adminToken,
        body: { fileType: "image/png", fileSize: 2048 },
      });
      assert.equal(stagingSig.status, 200);
      assert.equal(stagingSig.json.folder, "staging_products");
      assert.equal(stagingSig.json.apiSecret, undefined);

      // 3. ADMIN_EMAILS override directs order/reconciliation alerts only to staging inbox
      process.env.ADMIN_EMAILS = "staging-alerts@example.com, qa-admin@example.com";
      assert.deepEqual(getAdminEmails(), ["staging-alerts@example.com", "qa-admin@example.com"]);
      sentEmails.length = 0;

      const { token: buyerToken } = await seedUser({ email: "buyer-stg@example.com", mobile: "9000000081" });
      const p1 = seedProduct({ price: 150, mrp: 200, stock: 5 });
      await api("POST", "/api/cart/add", { token: buyerToken, body: { productId: p1._id, quantity: 1 } });
      const orderCreated = await api("POST", "/api/payment/create-order", { token: buyerToken, body: {} });
      const rzpOrderId = orderCreated.json.orderId;
      const placeRes = await api("POST", "/api/orders/place", {
        token: buyerToken,
        body: { razorpay_order_id: rzpOrderId, razorpay_payment_id: "pay_stg_1", razorpay_signature: signPayment(rzpOrderId, "pay_stg_1") },
      });
      assert.equal(placeRes.status, 200);
      await new Promise((r) => setTimeout(r, 20));
      const recipients = sentEmails.map((e) => e.to);
      assert.ok(recipients.includes("staging-alerts@example.com"));
      assert.ok(recipients.includes("qa-admin@example.com"));
      for (const prodEmail of DEFAULT_ADMIN_EMAILS) {
        assert.ok(!recipients.includes(prodEmail));
      }

      // 4. Production CORS defaults intact when STAGING_STRICT_CORS is unset
      delete process.env.STAGING_STRICT_CORS;
      process.env.FRONTEND_URL = "https://www.srigayathrireligious.com";
      const prodCors = await api("GET", "/api/products", {
        headers: { Origin: "https://sri-gayathri-fancy-religious.netlify.app" },
      });
      assert.equal(prodCors.headers.get("access-control-allow-origin"), "https://sri-gayathri-fancy-religious.netlify.app");

      // 5. STAGING_STRICT_CORS=true allows ONLY FRONTEND_URL and rejects production/unrelated origins
      process.env.STAGING_STRICT_CORS = "true";
      process.env.FRONTEND_URL = "https://sri-gayathri-staging.netlify.app";

      const allowedStg = await api("OPTIONS", "/api/products", {
        headers: {
          Origin: "https://sri-gayathri-staging.netlify.app",
          "Access-Control-Request-Method": "GET",
        },
      });
      assert.equal(allowedStg.headers.get("access-control-allow-origin"), "https://sri-gayathri-staging.netlify.app");

      for (const blockedOrigin of [
        "https://www.srigayathrireligious.com",
        "https://sri-gayathri-fancy-religious.netlify.app",
        "https://evil.example.com",
      ]) {
        const rejected = await api("OPTIONS", "/api/products", {
          headers: {
            Origin: blockedOrigin,
            "Access-Control-Request-Method": "GET",
          },
        });
        assert.equal(rejected.headers.get("access-control-allow-origin"), null);
      }
    } finally {
      if (prevAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
      else process.env.ADMIN_EMAILS = prevAdminEmails;
      if (prevFolder === undefined) delete process.env.CLOUDINARY_FOLDER;
      else process.env.CLOUDINARY_FOLDER = prevFolder;
      if (prevStrictCors === undefined) delete process.env.STAGING_STRICT_CORS;
      else process.env.STAGING_STRICT_CORS = prevStrictCors;
      if (prevFrontendUrl === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = prevFrontendUrl;
    }
  });

  test("fix 1: cookie-only mutations enforce Origin/Referer CSRF check while Bearer and GET remain allowed", async () => {
    const { token: buyerToken } = await seedUser({ email: "csrf-buyer@example.com", mobile: "9000000085" });
    const p1 = seedProduct({ price: 120, mrp: 150, stock: 5 });

    // Cookie-only POST without Origin/Referer is blocked (403)
    const noOrigin = await api("POST", "/api/cart/add", {
      headers: { Cookie: `token=${buyerToken}` },
      body: { productId: p1._id, quantity: 1 },
    });
    assert.equal(noOrigin.status, 403);

    // Cookie-only POST from disallowed Origin is blocked (403)
    const evilOrigin = await api("POST", "/api/cart/add", {
      headers: { Cookie: `token=${buyerToken}`, Origin: "https://evil.example.com" },
      body: { productId: p1._id, quantity: 1 },
    });
    assert.equal(evilOrigin.status, 403);

    // Cookie-only GET safely succeeds without CSRF rejection
    const cookieGet = await api("GET", "/api/users/profile", {
      headers: { Cookie: `token=${buyerToken}` },
    });
    assert.equal(cookieGet.status, 200);

    // Cookie-only POST from allowed store Origin succeeds
    const validCookiePost = await api("POST", "/api/cart/add", {
      headers: { Cookie: `token=${buyerToken}`, Origin: "https://www.srigayathrireligious.com" },
      body: { productId: p1._id, quantity: 1 },
    });
    assert.equal(validCookiePost.status, 200);

    // Bearer-authenticated POST succeeds cleanly regardless of cookie
    const bearerPost = await api("POST", "/api/cart/add", {
      token: buyerToken,
      body: { productId: p1._id, quantity: 1 },
    });
    assert.equal(bearerPost.status, 200);
  });

  test("Netlify Deploy Preview CORS and cookie-CSRF validation allow only official store previews and respect env disable flag", async () => {
    const prevAllowPreviews = process.env.ALLOW_NETLIFY_DEPLOY_PREVIEWS;
    const prevStrictCors = process.env.STAGING_STRICT_CORS;

    try {
      delete process.env.ALLOW_NETLIFY_DEPLOY_PREVIEWS;
      delete process.env.STAGING_STRICT_CORS;

      const { token: buyerToken } = await seedUser({ email: "preview-csrf@example.com", mobile: "9000000095" });
      const p1 = seedProduct({ price: 150, mrp: 200, stock: 5 });

      const previewOrigin = "https://deploy-preview-7--sri-gayathri-fancy-religious.netlify.app";
      const prodOrigins = [
        "https://www.srigayathrireligious.com",
        "https://sri-gayathri-fancy-religious.netlify.app",
      ];
      const rejectedOrigins = [
        "https://deploy-preview-7--other-site.netlify.app",
        "https://other-site.netlify.app",
        "https://evil.example",
        "https://deploy-preview-7--sri-gayathri-fancy-religious.netlify.app.evil.example",
        "http://deploy-preview-7--sri-gayathri-fancy-religious.netlify.app",
        "https://deploy-preview-abc--sri-gayathri-fancy-religious.netlify.app",
      ];

      // Shared helper checks
      assert.equal(isAllowedOrigin(previewOrigin), true);
      for (const okOrigin of prodOrigins) {
        assert.equal(isAllowedOrigin(okOrigin), true);
      }
      for (const badOrigin of rejectedOrigins) {
        assert.equal(isAllowedOrigin(badOrigin), false);
      }

      // Legitimate Netlify Deploy Preview receives CORS headers on GET & preflight OPTIONS
      const previewProducts = await api("GET", "/api/products", {
        headers: { Origin: previewOrigin },
      });
      assert.equal(previewProducts.status, 200);
      assert.equal(previewProducts.headers.get("access-control-allow-origin"), previewOrigin);
      assert.equal(previewProducts.headers.get("access-control-allow-credentials"), "true");

      const previewPreflight = await api("OPTIONS", "/api/users/login", {
        headers: {
          Origin: previewOrigin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type,authorization",
        },
      });
      assert.equal(previewPreflight.headers.get("access-control-allow-origin"), previewOrigin);
      assert.equal(previewPreflight.headers.get("access-control-allow-credentials"), "true");

      // Existing production origins continue receiving CORS headers
      for (const okOrigin of prodOrigins) {
        const prodRes = await api("GET", "/api/products", {
          headers: { Origin: okOrigin },
        });
        assert.equal(prodRes.status, 200);
        assert.equal(prodRes.headers.get("access-control-allow-origin"), okOrigin);
        assert.equal(prodRes.headers.get("access-control-allow-credentials"), "true");
      }

      // Disallowed Netlify sites and evil.example are rejected by CORS
      for (const badOrigin of rejectedOrigins) {
        const badCors = await api("OPTIONS", "/api/users/login", {
          headers: {
            Origin: badOrigin,
            "Access-Control-Request-Method": "POST",
          },
        });
        assert.equal(badCors.headers.get("access-control-allow-origin"), null);
      }

      // Cookie/CSRF protection uses the same origin policy
      const previewCookiePost = await api("POST", "/api/cart/add", {
        headers: { Cookie: `token=${buyerToken}`, Origin: previewOrigin },
        body: { productId: p1._id, quantity: 1 },
      });
      assert.equal(previewCookiePost.status, 200);

      for (const badOrigin of [
        "https://deploy-preview-7--other-site.netlify.app",
        "https://evil.example",
      ]) {
        const blockedCookiePost = await api("POST", "/api/cart/add", {
          headers: { Cookie: `token=${buyerToken}`, Origin: badOrigin },
          body: { productId: p1._id, quantity: 1 },
        });
        assert.equal(blockedCookiePost.status, 403);
      }

      // ALLOW_NETLIFY_DEPLOY_PREVIEWS=false disables preview origins while keeping production intact
      process.env.ALLOW_NETLIFY_DEPLOY_PREVIEWS = "false";
      assert.equal(isAllowedOrigin(previewOrigin), false);
      assert.equal(isAllowedOrigin("https://www.srigayathrireligious.com"), true);

      const disabledPreviewCors = await api("GET", "/api/products", {
        headers: { Origin: previewOrigin },
      });
      assert.equal(disabledPreviewCors.headers.get("access-control-allow-origin"), null);

      const disabledPreviewCookiePost = await api("POST", "/api/cart/add", {
        headers: { Cookie: `token=${buyerToken}`, Origin: previewOrigin },
        body: { productId: p1._id, quantity: 1 },
      });
      assert.equal(disabledPreviewCookiePost.status, 403);
    } finally {
      if (prevAllowPreviews === undefined) delete process.env.ALLOW_NETLIFY_DEPLOY_PREVIEWS;
      else process.env.ALLOW_NETLIFY_DEPLOY_PREVIEWS = prevAllowPreviews;
      if (prevStrictCors === undefined) delete process.env.STAGING_STRICT_CORS;
      else process.env.STAGING_STRICT_CORS = prevStrictCors;
    }
  });

  test("fix 4 & 5: verify-email respects ADMIN_EMAILS consistently and GET /reset/:token enforces rate limit", async () => {
    const prevAdminEmails = process.env.ADMIN_EMAILS;
    try {
      process.env.ADMIN_EMAILS = "consistent-admin@example.com";

      const reg = await api("POST", "/api/users/register", {
        body: {
          username: "Consistent Admin",
          email: "consistent-admin@example.com",
          mobile: "9000000086",
          address: "Admin Street, Velankanni",
          password: "StrongPassword@123",
        },
      });
      assert.equal(reg.status, 200);
      const verifyMail = sentEmails.find((e) => e.to === "consistent-admin@example.com");
      const verifyToken = verifyMail.html.match(/verify-email\/([a-f0-9]{64})/)[1];

      const verified = await api("GET", `/api/users/verify-email/${verifyToken}`);
      assert.equal(verified.status, 200);
      const createdAdmin = stores.users.find((u) => u.email === "consistent-admin@example.com");
      assert.equal(createdAdmin.isAdmin, true);

      // GET /api/users/reset/:token returns 429 once limit (20 per 15m) is exceeded
      let lastStatus = 200;
      for (let i = 0; i < 21; i++) {
        const res = await api("GET", "/api/users/reset/invalid-token-probe");
        lastStatus = res.status;
      }
      assert.equal(lastStatus, 429);
    } finally {
      if (prevAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
      else process.env.ADMIN_EMAILS = prevAdminEmails;
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Razorpay Refund Creation, Webhooks, Idempotency & Notifications
// ---------------------------------------------------------------------------
describe("Razorpay Refund Initiation, Webhooks & Email Notifications", () => {
  const createPaidOrder = async ({ email = "refundbuyer@example.com", username = "Devotee Priya", totalPrice = 450, mobile = "9000000101" } = {}) => {
    const { user, token } = await seedUser({ email, username, mobile });
    const p1 = seedProduct({ name: "Brass Diya", price: totalPrice, mrp: totalPrice + 50, stock: 5 });
    await api("POST", "/api/cart/add", { token, body: { productId: p1._id, quantity: 1 } });
    const created = await api("POST", "/api/payment/create-order", { token, body: {} });
    const rzpOrderId = created.json.orderId;
    const payId = `pay_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    await api("POST", "/api/orders/place", {
      token,
      body: {
        razorpay_order_id: rzpOrderId,
        razorpay_payment_id: payId,
        razorpay_signature: signPayment(rzpOrderId, payId),
      },
    });
    sentEmails.length = 0;
    return { user, token, order: stores.orders[stores.orders.length - 1], payId, rzpOrderId };
  };

  test("cancelling a paid order restores stock without sending a fake refund email before Razorpay confirms refund", async () => {
    const { user, token, order } = await createPaidOrder({ email: "cancelonly@example.com" });
    assert.equal(stores.products[0].stock, 4);

    const cancelRes = await api("PUT", `/api/orders/cancel/${order._id}`, { token });
    assert.equal(cancelRes.status, 200);
    assert.equal(stores.products[0].stock, 5);
    assert.equal(stores.orders[0].status, "Cancelled");
    assert.equal(stores.orders[0].refundStatus, "none");

    const customerEmails = sentEmails.filter((e) => e.to === user.email);
    assert.equal(customerEmails.length, 1);
    assert.equal(customerEmails[0].subject, "Order Cancellation Confirmation");
    assert.ok(!customerEmails.some((e) => e.subject.includes("Refund")));
  });

  test("admin refund creation requires admin auth, calls Razorpay once, keeps Cancelled status distinct, and sends Refund Initiated email once", async () => {
    const { user, token: buyerToken, order, payId } = await createPaidOrder({ email: "fullrefund@example.com", username: "Arjun" });
    const { token: adminToken } = await seedUser({ email: "refundadmin@example.com", mobile: "9000000102", isAdmin: true });

    await api("PUT", `/api/orders/cancel/${order._id}`, { token: buyerToken });
    sentEmails.length = 0;

    // Non-admin & unauth blocked
    assert.equal((await api("POST", `/api/payment/refund/${order._id}`, { body: {} })).status, 401);
    assert.equal((await api("POST", `/api/payment/refund/${order._id}`, { token: buyerToken, body: {} })).status, 403);

    // Valid admin full refund succeeds
    const refundRes = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { reason: "Customer cancelled order" },
    });
    assert.equal(refundRes.status, 200);
    assert.equal(refundRes.json.order.status, "Cancelled");
    assert.equal(refundRes.json.order.refundStatus, "processing");
    assert.equal(refundRes.json.order.refundAmount, 500);
    const refundId = refundRes.json.refund.refundId;
    assert.ok(refundId.startsWith("rfnd_mock_"));

    // Verify Refund Initiated email content & support details
    const initiatedMail = sentEmails.find((e) => e.to === user.email);
    assert.ok(initiatedMail);
    assert.equal(initiatedMail.subject, `Refund Initiated – Order #${order._id.toString().slice(-6)}`);
    assert.ok(initiatedMail.html.includes("Arjun"));
    assert.ok(initiatedMail.html.includes(order._id.toString()));
    assert.ok(initiatedMail.html.includes(refundId));
    assert.ok(initiatedMail.html.includes("₹500"));
    assert.ok(initiatedMail.html.includes("Processing"));
    assert.ok(initiatedMail.html.includes("5–7 working days"));
    assert.ok(initiatedMail.html.includes("depending on your bank or payment provider"));
    assert.ok(initiatedMail.html.includes("loheshwaran311@gmail.com"));

    // Subsequent refund.created webhook for the same refundId MUST NOT send a duplicate email (notification idempotency)
    const whCreated = {
      event: "refund.created",
      payload: {
        refund: {
          entity: {
            id: refundId,
            payment_id: payId,
            amount: 50000,
            currency: "INR",
            status: "pending",
            created_at: Math.floor(Date.now() / 1000),
          },
        },
      },
    };
    const rawCreated = JSON.stringify(whCreated);
    const whRes = await api("POST", "/api/payment/webhook", {
      rawBody: rawCreated,
      headers: {
        "x-razorpay-signature": signWebhook(rawCreated),
        "x-razorpay-event-id": "evt_after_api_created",
      },
    });
    assert.equal(whRes.status, 200);
    assert.equal(sentEmails.filter((e) => e.to === user.email).length, 1);

    // Duplicate admin refund attempt after full refund fails cleanly (409)
    const overRefund = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 100 },
    });
    assert.equal(overRefund.status, 409);
  });

  test("refund webhooks handle refund.created -> refund.processed, duplicate deliveries, and invalid signatures", async () => {
    const { user, token: buyerToken, order, payId, rzpOrderId } = await createPaidOrder({ email: "whrefund@example.com", username: "Meena" });
    await api("PUT", `/api/orders/cancel/${order._id}`, { token: buyerToken });
    sentEmails.length = 0;

    const createdPayload = JSON.stringify({
      event: "refund.created",
      payload: {
        refund: {
          entity: {
            id: "rfnd_dash_1",
            payment_id: payId,
            amount: 50000,
            currency: "INR",
            status: "pending",
            created_at: 1733140000,
          },
        },
        payment: { entity: { id: payId, order_id: rzpOrderId } },
      },
    });

    // Reject invalid signature
    assert.equal(
      (await api("POST", "/api/payment/webhook", {
        rawBody: createdPayload,
        headers: { "x-razorpay-signature": "0".repeat(64) },
      })).status,
      400
    );
    assert.equal(sentEmails.length, 0);

    // Deliver refund.created twice (with same event id and repeated retry) -> single initiated email
    const c1 = await api("POST", "/api/payment/webhook", {
      rawBody: createdPayload,
      headers: { "x-razorpay-signature": signWebhook(createdPayload), "x-razorpay-event-id": "evt_rc_1" },
    });
    const c2 = await api("POST", "/api/payment/webhook", {
      rawBody: createdPayload,
      headers: { "x-razorpay-signature": signWebhook(createdPayload), "x-razorpay-event-id": "evt_rc_1" },
    });
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    assert.equal(c2.text, "already processed");
    assert.equal(
      sentEmails.filter((e) => e.subject === `Refund Initiated – Order #${order._id.toString().slice(-6)}`).length,
      1
    );

    // Deliver refund.processed -> updates status cleanly and sends processed email once
    const processedPayload = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: {
          entity: {
            id: "rfnd_dash_1",
            payment_id: payId,
            amount: 50000,
            currency: "INR",
            status: "processed",
            created_at: 1733145000,
          },
        },
      },
    });
    const p1 = await api("POST", "/api/payment/webhook", {
      rawBody: processedPayload,
      headers: { "x-razorpay-signature": signWebhook(processedPayload), "x-razorpay-event-id": "evt_rp_1" },
    });
    const p2 = await api("POST", "/api/payment/webhook", {
      rawBody: processedPayload,
      headers: { "x-razorpay-signature": signWebhook(processedPayload), "x-razorpay-event-id": "evt_rp_retry_2" },
    });
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    assert.equal(stores.orders[0].refundStatus, "processed");
    assert.equal(stores.orders[0].status, "Cancelled");

    const processedEmails = sentEmails.filter((e) => e.to === user.email && e.subject === "Your Refund Has Been Processed – Sri Gayathri Religious");
    assert.equal(processedEmails.length, 1);
    assert.ok(processedEmails[0].html.includes("rfnd_dash_1"));
    assert.ok(processedEmails[0].html.includes("Processed"));
    assert.ok(processedEmails[0].html.includes("additional time to credit"));
  });

  test("out-of-order refund.created after refund.processed does not downgrade state or send late initiation email", async () => {
    const { user, order, payId } = await createPaidOrder({ email: "outoforder@example.com" });

    const processedRaw = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: {
          entity: { id: "rfnd_ooo_1", payment_id: payId, amount: 50000, currency: "INR", status: "processed", created_at: 1733150000 },
        },
      },
    });
    await api("POST", "/api/payment/webhook", {
      rawBody: processedRaw,
      headers: { "x-razorpay-signature": signWebhook(processedRaw) },
    });
    assert.equal(stores.orders[0].refundStatus, "processed");
    assert.equal(sentEmails.filter((e) => e.to === user.email).length, 1);

    // Delayed refund.created arrives afterwards
    const lateCreatedRaw = JSON.stringify({
      event: "refund.created",
      payload: {
        refund: {
          entity: { id: "rfnd_ooo_1", payment_id: payId, amount: 50000, currency: "INR", status: "pending", created_at: 1733149000 },
        },
      },
    });
    const lateRes = await api("POST", "/api/payment/webhook", {
      rawBody: lateCreatedRaw,
      headers: { "x-razorpay-signature": signWebhook(lateCreatedRaw) },
    });
    assert.equal(lateRes.status, 200);
    assert.equal(stores.orders[0].refundStatus, "processed");
    assert.equal(stores.orders[0].refunds[0].status, "processed");
    assert.equal(sentEmails.filter((e) => e.to === user.email).length, 1);
  });

  test("refund.failed alerts admins, sets manual attention flag, avoids misleading customer email, and hides technical failure details from customer GET /orders", async () => {
    const { user, token: buyerToken, order, payId } = await createPaidOrder({ email: "failbuyer@example.com" });
    const { token: adminToken } = await seedUser({ email: "failadmin@example.com", mobile: "9000000103", isAdmin: true });

    const failedRaw = JSON.stringify({
      event: "refund.failed",
      payload: {
        refund: {
          entity: {
            id: "rfnd_fail_1",
            payment_id: payId,
            amount: 50000,
            currency: "INR",
            status: "failed",
            error_code: "BAD_REQUEST_ERROR",
            error_description: "Internal gateway settlement timeout at acquirer bank",
            created_at: 1733151000,
          },
        },
      },
    });
    const res = await api("POST", "/api/payment/webhook", {
      rawBody: failedRaw,
      headers: { "x-razorpay-signature": signWebhook(failedRaw) },
    });
    assert.equal(res.status, 200);
    assert.equal(stores.orders[0].refundStatus, "failed");
    assert.equal(stores.orders[0].refundNotificationNeedsAttention, true);
    assert.match(stores.orders[0].refundFailureReason, /BAD_REQUEST_ERROR/);

    // Customer received ZERO "refunded" emails; admins received failure alert
    assert.equal(sentEmails.filter((e) => e.to === user.email).length, 0);
    const adminAlerts = sentEmails.filter((e) => e.subject.includes("URGENT Refund Failed"));
    assert.ok(adminAlerts.length >= 1);
    assert.ok(adminAlerts[0].html.includes("rfnd_fail_1"));
    assert.ok(adminAlerts[0].html.includes("Internal gateway settlement timeout"));

    // Customer GET /api/orders hides internal error details while exposing safe status
    const custOrders = await api("GET", "/api/orders", { token: buyerToken });
    assert.equal(custOrders.status, 200);
    assert.equal(custOrders.json[0].refundStatus, "failed");
    assert.equal(custOrders.json[0].refundFailureReason, undefined);
    assert.equal(custOrders.json[0].refundNotificationNeedsAttention, undefined);
    assert.equal(custOrders.json[0].refunds[0].failureReason, undefined);

    // Admin GET /api/orders/all sees full diagnostic failure indicator
    const admOrders = await api("GET", "/api/orders/all", { token: adminToken });
    assert.equal(admOrders.status, 200);
    assert.equal(admOrders.json[0].refundNotificationNeedsAttention, true);
    assert.match(admOrders.json[0].refundFailureReason, /BAD_REQUEST_ERROR/);
  });

  test("partial refunds track partial amounts cleanly, reject over-refunds, and support sequential second refund", async () => {
    const { user, order, payId } = await createPaidOrder({ email: "partial@example.com", totalPrice: 350 });
    const { token: adminToken } = await seedUser({ email: "partadmin@example.com", mobile: "9000000104", isAdmin: true });

    // Refund ₹150 of ₹400
    const r1 = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 150, reason: "Damaged item" },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.order.refundStatus, "processing");
    assert.equal(r1.json.order.refundAmount, 150);

    const initiatedMail = sentEmails.find((e) => e.to === user.email);
    assert.ok(initiatedMail.html.includes("Partial refund"));
    assert.ok(initiatedMail.html.includes("₹150"));

    // Over-refund ₹300 (> ₹250 remaining) must fail (400)
    const over = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 300 },
    });
    assert.equal(over.status, 400);

    // Process first partial refund via webhook, then refund remaining ₹250
    const p1Raw = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: {
          entity: { id: r1.json.refund.refundId, payment_id: payId, amount: 15000, currency: "INR", status: "processed" },
        },
      },
    });
    await api("POST", "/api/payment/webhook", {
      rawBody: p1Raw,
      headers: { "x-razorpay-signature": signWebhook(p1Raw) },
    });
    assert.equal(stores.orders[0].refundStatus, "processed");
    assert.equal(stores.orders[0].refundAmount, 150);

    const r2 = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 250, reason: "Remaining item refund" },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.order.refundStatus, "processing");
    assert.equal(r2.json.order.refundAmount, 400);
  });

  test("handles missing customer email and email provider outage without failing refund creation or webhooks", async () => {
    const { order, payId } = await createPaidOrder({ email: "temp-has@example.com" });
    const { token: adminToken } = await seedUser({ email: "resiladmin@example.com", mobile: "9000000105", isAdmin: true });

    // Remove customer email before refund
    stores.users[0].email = "";

    const r1 = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 200 },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.order.refundStatus, "processing");
    assert.equal(sentEmails.length, 0);

    // Now restore email and simulate email provider outage during webhook refund.processed
    stores.users[0].email = "restored@example.com";
    emailShouldFail = true;

    const procRaw = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: {
          entity: { id: r1.json.refund.refundId, payment_id: payId, amount: 20000, currency: "INR", status: "processed" },
        },
      },
    });
    const whRes = await api("POST", "/api/payment/webhook", {
      rawBody: procRaw,
      headers: { "x-razorpay-signature": signWebhook(procRaw) },
    });
    assert.equal(whRes.status, 200);
    assert.equal(stores.orders[0].refundStatus, "processed");
  });

  test("ignores webhook if refund belongs to mismatched Razorpay order or exceeds order total", async () => {
    const { order, payId } = await createPaidOrder({ email: "mismatchwh@example.com", totalPrice: 300 });

    const wrongOrderRaw = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: { entity: { id: "rfnd_bad_ord", payment_id: payId, amount: 30000, currency: "INR" } },
        payment: { entity: { id: payId, order_id: "order_different_account" } },
      },
    });
    const wrongOrdRes = await api("POST", "/api/payment/webhook", {
      rawBody: wrongOrderRaw,
      headers: { "x-razorpay-signature": signWebhook(wrongOrderRaw) },
    });
    assert.equal(wrongOrdRes.status, 200);
    assert.equal(wrongOrdRes.text, "refund payment order mismatch ignored");
    assert.equal(stores.orders[0].refundStatus, "none");

    const excessiveAmtRaw = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: { entity: { id: "rfnd_over_amt", payment_id: payId, amount: 90000, currency: "INR" } },
      },
    });
    const overRes = await api("POST", "/api/payment/webhook", {
      rawBody: excessiveAmtRaw,
      headers: { "x-razorpay-signature": signWebhook(excessiveAmtRaw) },
    });
    assert.equal(overRes.status, 200);
    assert.equal(overRes.text, "invalid refund payload ignored");
    assert.equal(stores.orders[0].refundStatus, "none");
  });

  test("webhook DB failure marks event failed and allows safe retry without duplicate refund records", async () => {
    const { user, payId } = await createPaidOrder({ email: "whretry@example.com", totalPrice: 450 });

    const createdRaw = JSON.stringify({
      event: "refund.created",
      payload: {
        refund: { entity: { id: "rfnd_retry_wh_1", payment_id: payId, amount: 45000, currency: "INR", status: "pending" } },
      },
    });

    // Simulate transient DB write failure during webhook processing
    mockOrderSaveFailOnce = true;
    const failRes = await api("POST", "/api/payment/webhook", {
      rawBody: createdRaw,
      headers: { "x-razorpay-signature": signWebhook(createdRaw), "x-razorpay-event-id": "evt_fail_retry_1" },
    });
    assert.equal(failRes.status, 500);
    assert.equal(stores.orders[0].refundStatus, "none");
    assert.equal(sentEmails.length, 0);

    const failedEvt = stores.webhookEvents.find((w) => w.eventId === "evt:evt_fail_retry_1");
    assert.equal(failedEvt.status, "failed");
    assert.equal(failedEvt.attempts, 1);

    // Subsequent retry succeeds cleanly, updates order once, marks processed, and sends 1 email
    const retryRes = await api("POST", "/api/payment/webhook", {
      rawBody: createdRaw,
      headers: { "x-razorpay-signature": signWebhook(createdRaw), "x-razorpay-event-id": "evt_fail_retry_1" },
    });
    assert.equal(retryRes.status, 200);
    assert.equal(stores.orders[0].refundStatus, "processing");
    assert.equal(stores.orders[0].refunds.length, 1);

    const processedEvt = stores.webhookEvents.find((w) => w.eventId === "evt:evt_fail_retry_1");
    assert.equal(processedEvt.status, "processed");
    assert.equal(processedEvt.attempts, 2);
    assert.equal(sentEmails.filter((e) => e.to === user.email).length, 1);
  });

  test("email provider failure keeps notification retryable without false sent state, and retry never duplicates", async () => {
    const { user, order } = await createPaidOrder({ email: "emailretry@example.com", totalPrice: 450 });
    const { token: adminToken } = await seedUser({ email: "emailretryadm@example.com", mobile: "9000000111", isAdmin: true });

    emailShouldFail = true;
    const refundRes = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 500 },
    });
    assert.equal(refundRes.status, 200);
    assert.equal(stores.orders[0].refundStatus, "processing");
    assert.equal(stores.orders[0].refunds[0].notifications.initiated.status, "failed");
    assert.equal(stores.orders[0].refunds[0].notifications.initiated.sentAt, undefined);
    assert.equal(stores.orders[0].refunds[0].initiatedEmailSentAt, undefined);
    assert.equal(sentEmails.length, 0);

    // Recover email provider and retry notification safely
    emailShouldFail = false;
    const retry1 = await api("POST", `/api/payment/refund/${order._id}/retry-notification`, {
      token: adminToken,
      body: { refundId: refundRes.json.refund.refundId, stage: "initiated" },
    });
    assert.equal(retry1.status, 200);
    assert.equal(retry1.json.results[0].status, "sent");
    assert.equal(stores.orders[0].refunds[0].notifications.initiated.status, "sent");
    assert.ok(stores.orders[0].refunds[0].notifications.initiated.sentAt);
    assert.equal(sentEmails.filter((e) => e.to === user.email).length, 1);

    // Calling retry again must NOT duplicate already-sent email
    const retry2 = await api("POST", `/api/payment/refund/${order._id}/retry-notification`, {
      token: adminToken,
      body: { refundId: refundRes.json.refund.refundId, stage: "initiated" },
    });
    assert.equal(retry2.status, 200);
    assert.equal(retry2.json.results[0].status, "already_sent");
    assert.equal(sentEmails.filter((e) => e.to === user.email).length, 1);
  });

  test("concurrent duplicate refund webhooks serialize safely and never emit duplicate emails or records", async () => {
    const { user, payId } = await createPaidOrder({ email: "concwh@example.com", totalPrice: 600 });
    emailDelayMs = 25;

    const payloadA = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: { entity: { id: "rfnd_conc_1", payment_id: payId, amount: 60000, currency: "INR", status: "processed" } },
      },
    });
    const payloadB = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: { entity: { id: "rfnd_conc_1", payment_id: payId, amount: 60000, currency: "INR", status: "processed" } },
      },
    });

    const [rA, rB] = await Promise.all([
      api("POST", "/api/payment/webhook", {
        rawBody: payloadA,
        headers: { "x-razorpay-signature": signWebhook(payloadA), "x-razorpay-event-id": "evt_conc_a" },
      }),
      api("POST", "/api/payment/webhook", {
        rawBody: payloadB,
        headers: { "x-razorpay-signature": signWebhook(payloadB), "x-razorpay-event-id": "evt_conc_b" },
      }),
    ]);

    assert.equal(rA.status, 200);
    assert.equal(rB.status, 200);
    assert.equal(stores.orders[0].refundStatus, "processed");
    assert.equal(stores.orders[0].refunds.length, 1);
    assert.equal(sentEmails.filter((e) => e.to === user.email).length, 1);
  });

  test("uncertain Razorpay timeout prevents blind duplicate refund and recovers safely via reconciliation", async () => {
    const { user, order, payId } = await createPaidOrder({ email: "reconcile@example.com", totalPrice: 450 });
    const { token: adminToken } = await seedUser({ email: "recadm@example.com", mobile: "9000000112", isAdmin: true });

    let refundCalls = 0;
    let capturedReceipt = null;
    mockRefundImpl = async (paymentId, opts) => {
      refundCalls++;
      capturedReceipt = opts.receipt;
      // Simulate gateway created refund but HTTP timed out before returning to backend
      throw new Error("ETIMEDOUT awaiting Razorpay refund response");
    };

    const timedOut = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 500, reason: "Timeout check" },
    });
    assert.equal(timedOut.status, 504);
    assert.equal(timedOut.json.code, "REFUND_OUTCOME_UNCERTAIN");
    assert.equal(stores.orders[0].activeRefundAttempt.status, "uncertain");
    assert.equal(refundCalls, 1);

    // Blind retry by admin MUST be blocked without calling Razorpay a second time
    const blindRetry = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 500 },
    });
    assert.equal(blindRetry.status, 409);
    assert.equal(blindRetry.json.code, "REFUND_RECONCILIATION_REQUIRED");
    assert.equal(refundCalls, 1);

    // Reconcile queries Razorpay fetchMultipleRefund and recovers the created refund without issuing a second one
    mockFetchMultipleRefundImpl = async () => ({
      entity: "collection",
      count: 1,
      items: [
        {
          id: "rfnd_recovered_timeout_1",
          amount: 50000,
          currency: "INR",
          payment_id: payId,
          status: "pending",
          receipt: capturedReceipt,
          notes: { attemptId: capturedReceipt, orderId: order._id.toString() },
          created_at: Math.floor(Date.now() / 1000),
        },
      ],
    });

    const recRes = await api("POST", `/api/payment/refund/${order._id}/reconcile`, { token: adminToken });
    assert.equal(recRes.status, 200);
    assert.equal(recRes.json.matchedAttempt, true);
    assert.equal(recRes.json.matchedAttemptRefundId, "rfnd_recovered_timeout_1");
    assert.equal(stores.orders[0].activeRefundAttempt, null);
    assert.equal(stores.orders[0].refundStatus, "processing");
    assert.equal(stores.orders[0].refundAmount, 500);
    assert.equal(
      sentEmails.filter(
        (e) => e.to === user.email && e.subject === `Refund Initiated – Order #${order._id.toString().slice(-6)}`
      ).length,
      1
    );
    assert.equal(refundCalls, 1);
  });

  test("DB save failure after Razorpay creation locks attempt as uncertain, while failed refunds never count toward refunded total or cumulative webhook cap", async () => {
    const { order, payId } = await createPaidOrder({ email: "capcheck@example.com", totalPrice: 450 });
    const { token: adminToken } = await seedUser({ email: "capadm@example.com", mobile: "9000000113", isAdmin: true });

    // 1. Simulate Razorpay failure webhook for ₹500 -> refundAmount must stay 0 (not counted as refunded)
    const failWhRaw = JSON.stringify({
      event: "refund.failed",
      payload: {
        refund: { entity: { id: "rfnd_fail_zero", payment_id: payId, amount: 50000, currency: "INR", status: "failed", error_code: "GATEWAY_ERROR" } },
      },
    });
    await api("POST", "/api/payment/webhook", {
      rawBody: failWhRaw,
      headers: { "x-razorpay-signature": signWebhook(failWhRaw) },
    });
    assert.equal(stores.orders[0].refundStatus, "failed");
    assert.equal(stores.orders[0].refundAmount, 0);

    // 2. Cumulative partial refund webhooks exceeding order total (300 + 250 > 500) must reject the excessive second refund
    const part1Raw = JSON.stringify({
      event: "refund.processed",
      payload: {
        refund: { entity: { id: "rfnd_part_ok", payment_id: payId, amount: 30000, currency: "INR", status: "processed" } },
      },
    });
    const part2ExcessiveRaw = JSON.stringify({
      event: "refund.created",
      payload: {
        refund: { entity: { id: "rfnd_part_over", payment_id: payId, amount: 25000, currency: "INR", status: "pending" } },
      },
    });
    await api("POST", "/api/payment/webhook", {
      rawBody: part1Raw,
      headers: { "x-razorpay-signature": signWebhook(part1Raw) },
    });
    const overPartRes = await api("POST", "/api/payment/webhook", {
      rawBody: part2ExcessiveRaw,
      headers: { "x-razorpay-signature": signWebhook(part2ExcessiveRaw) },
    });
    assert.equal(overPartRes.status, 200);
    assert.equal(overPartRes.text, "invalid refund payload ignored");
    assert.equal(stores.orders[0].refundAmount, 300);

    // 3. DB save failure right after Razorpay creates remaining ₹200 refund locks as uncertain instead of allowing double refund
    let createdOnGateway = null;
    mockRefundImpl = async (paymentId, opts) => {
      createdOnGateway = {
        id: "rfnd_save_fail_rec",
        amount: opts.amount,
        currency: "INR",
        payment_id: paymentId,
        status: "pending",
        receipt: opts.receipt,
        notes: opts.notes,
        created_at: Math.floor(Date.now() / 1000),
      };
      mockOrderSaveFailOnce = true;
      return createdOnGateway;
    };

    const dbFailRes = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 200 },
    });
    assert.equal(dbFailRes.status, 500);
    assert.equal(dbFailRes.json.code, "REFUND_OUTCOME_UNCERTAIN");
    assert.equal(stores.orders[0].activeRefundAttempt.status, "uncertain");

    mockFetchMultipleRefundImpl = async () => ({ entity: "collection", count: 1, items: [createdOnGateway] });
    const recRes = await api("POST", `/api/payment/refund/${order._id}/reconcile`, { token: adminToken });
    assert.equal(recRes.status, 200);
    assert.equal(stores.orders[0].refundAmount, 500);
    assert.equal(stores.orders[0].activeRefundAttempt, null);
  });

  // -------------------------------------------------------------------------
  // PR #2 Critical Production Fixes Regression Tests
  // -------------------------------------------------------------------------
  test("1. upsertRefundRecord returns live Mongoose subdocument so notification mutations persist on real Order schema", () => {
    const realOrder = new Order({
      user: newOid(),
      items: [{ productId: newOid(), name: "Brass Lamp", price: 500, quantity: 1 }],
      totalAmount: 500,
      customerName: "Subdoc User",
      mobile: "9999999999",
      address: "10 Temple Street",
      status: "Cancelled",
      razorpayPaymentId: "pay_real_subdoc_1",
    });

    const { record, downgradedOrSkipped } = upsertRefundRecord(realOrder, {
      refundId: "rfnd_real_subdoc_1",
      attemptId: "refatt_real_1",
      paymentId: "pay_real_subdoc_1",
      amountInr: 500,
      currency: "INR",
      targetStatus: "processing",
      reason: "Customer cancelled",
    });

    assert.equal(downgradedOrSkipped, false);
    assert.strictEqual(record, realOrder.refunds[0]);

    record.notifications.initiated.status = "sent";
    record.notifications.initiated.attempts = 1;
    record.notifications.initiated.sentAt = new Date();
    computeOrderRefundSummary(realOrder);

    const serialized = realOrder.toObject();
    assert.equal(serialized.refunds.length, 1);
    assert.equal(serialized.refunds[0].notifications.initiated.status, "sent");
    assert.equal(serialized.refunds[0].notifications.initiated.attempts, 1);
    assert.equal(serialized.refundStatus, "processing");
  });

  test("2. updateOrderWithRetry retries cleanly on optimistic concurrency VersionError without losing concurrent changes", async () => {
    const order = await new Order({
      user: newOid(),
      items: [{ productId: newOid(), name: "Rosary", price: 300, quantity: 1 }],
      totalAmount: 300,
      customerName: "Original Name",
      mobile: "9888888888",
      address: "11 Church St",
      status: "Pending",
      razorpayPaymentId: "pay_occ_1",
    }).save();

    let mutateCalls = 0;
    const { order: saved } = await updateOrderWithRetry(order._id, async (freshOrder) => {
      mutateCalls += 1;
      if (mutateCalls === 1) {
        // Simulate a concurrent writer modifying the DB record after freshOrder was read
        await Order.findOneAndUpdate(
          { _id: order._id },
          { $set: { customerName: "Concurrent Webhook Name" } }
        );
      }
      freshOrder.deliveryInstructions = "Leave at front desk";
      return { ok: true };
    });

    assert.equal(mutateCalls, 2);
    assert.equal(saved.customerName, "Concurrent Webhook Name");
    assert.equal(saved.deliveryInstructions, "Leave at front desk");
  });

  test("3. Concurrent POST /refund and faster refund.processed webhook never downgrade refund state, duplicate emails, or allow concurrent over-refunds", async () => {
    const { user, order, payId, rzpOrderId } = await createPaidOrder({
      email: "raceorder@example.com",
      totalPrice: 450,
    });
    const { token: adminToken } = await seedUser({ email: "raceadm@example.com", mobile: "9000000201", isAdmin: true });

    // While POST /refund awaits Razorpay, refund.processed webhook completes first!
    mockRefundImpl = async (paymentId, opts) => {
      const processedWh = JSON.stringify({
        event: "refund.processed",
        payload: {
          payment: { entity: { id: paymentId, order_id: rzpOrderId } },
          refund: {
            entity: {
              id: "rfnd_race_processed_1",
              payment_id: paymentId,
              amount: 50000,
              currency: "INR",
              status: "processed",
              receipt: opts.receipt,
              notes: opts.notes,
              created_at: Math.floor(Date.now() / 1000),
            },
          },
        },
      });
      const whRes = await api("POST", "/api/payment/webhook", {
        rawBody: processedWh,
        headers: { "x-razorpay-signature": signWebhook(processedWh), "x-razorpay-event-id": "evt_race_proc_1" },
      });
      assert.equal(whRes.status, 200);

      // Delayed Razorpay API response still returns status: "pending"
      return {
        id: "rfnd_race_processed_1",
        amount: opts.amount,
        currency: "INR",
        payment_id: paymentId,
        status: "pending",
        receipt: opts.receipt,
        notes: opts.notes,
        created_at: Math.floor(Date.now() / 1000),
      };
    };

    const refRes = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 500, reason: "Race check" },
    });
    assert.equal(refRes.status, 200);
    assert.equal(stores.orders[0].refundStatus, "processed");
    assert.equal(stores.orders[0].activeRefundAttempt, null);

    // Late out-of-order refund.created webhook also refuses downgrade
    const lateCreated = JSON.stringify({
      event: "refund.created",
      payload: {
        payment: { entity: { id: payId, order_id: rzpOrderId } },
        refund: {
          entity: {
            id: "rfnd_race_processed_1",
            payment_id: payId,
            amount: 50000,
            currency: "INR",
            status: "pending",
            created_at: Math.floor(Date.now() / 1000) - 5,
          },
        },
      },
    });
    await api("POST", "/api/payment/webhook", {
      rawBody: lateCreated,
      headers: { "x-razorpay-signature": signWebhook(lateCreated), "x-razorpay-event-id": "evt_race_created_late" },
    });
    assert.equal(stores.orders[0].refundStatus, "processed");
    assert.equal(
      sentEmails.filter((e) => e.to === user.email && e.subject === "Your Refund Has Been Processed – Sri Gayathri Religious").length,
      1
    );
    assert.equal(
      sentEmails.filter((e) => e.to === user.email && e.subject === getRefundInitiatedSubject(order._id)).length,
      0
    );

    // Parallel partial refunds on another order cannot both acquire lease or exceed balance
    const partialOrder = await createPaidOrder({ email: "parallelpart@example.com", mobile: "9000000299", totalPrice: 450 });
    let parallelCalls = 0;
    mockRefundImpl = async (paymentId, opts) => {
      parallelCalls += 1;
      await new Promise((r) => setTimeout(r, 80));
      return {
        id: "rfnd_parallel_part_" + parallelCalls,
        amount: opts.amount,
        currency: "INR",
        payment_id: paymentId,
        status: "processed",
        receipt: opts.receipt,
        notes: opts.notes,
        created_at: Math.floor(Date.now() / 1000),
      };
    };

    const [p1, p2] = await Promise.all([
      api("POST", `/api/payment/refund/${partialOrder.order._id}`, { token: adminToken, body: { amount: 300 } }),
      api("POST", `/api/payment/refund/${partialOrder.order._id}`, { token: adminToken, body: { amount: 300 } }),
    ]);
    const statuses = [p1.status, p2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(parallelCalls, 1);
  });

  test("4 & 5. Notification failure after DB refund save returns HTTP 200 (not 500 UNCERTAIN), concurrent retries send only one email", async () => {
    const { user, order, payId } = await createPaidOrder({ email: "notifretry@example.com", totalPrice: 450 });
    const { token: adminToken } = await seedUser({ email: "notifadm@example.com", mobile: "9000000202", isAdmin: true });

    let rzpRefundCalls = 0;
    mockRefundImpl = async (paymentId, opts) => {
      rzpRefundCalls += 1;
      return {
        id: "rfnd_notif_retry_1",
        amount: opts.amount,
        currency: "INR",
        payment_id: paymentId,
        status: "pending",
        receipt: opts.receipt,
        notes: opts.notes,
        created_at: Math.floor(Date.now() / 1000),
      };
    };

    // Fail email on initial refund creation: DB save succeeds so response MUST be 200, NOT 500 REFUND_OUTCOME_UNCERTAIN
    emailShouldFail = true;
    const refRes = await api("POST", `/api/payment/refund/${order._id}`, {
      token: adminToken,
      body: { amount: 500 },
    });
    assert.equal(refRes.status, 200);
    assert.equal(refRes.json.notificationStatus, "failed");
    assert.equal(refRes.json.code, undefined);
    assert.equal(stores.orders[0].refundStatus, "processing");
    assert.equal(stores.orders[0].refundAmount, 500);
    assert.equal(stores.orders[0].activeRefundAttempt, null);
    assert.equal(stores.orders[0].refundNotificationNeedsAttention, true);
    assert.equal(stores.orders[0].refunds[0].notifications.initiated.status, "failed");

    // Recover email provider and trigger two simultaneous retry-notification calls
    emailShouldFail = false;
    emailDelayMs = 80;
    const [r1, r2] = await Promise.all([
      api("POST", `/api/payment/refund/${order._id}/retry-notification`, {
        token: adminToken,
        body: { refundId: "rfnd_notif_retry_1", stage: "initiated" },
      }),
      api("POST", `/api/payment/refund/${order._id}/retry-notification`, {
        token: adminToken,
        body: { refundId: "rfnd_notif_retry_1", stage: "initiated" },
      }),
    ]);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(rzpRefundCalls, 1);

    const outcomes = [r1.json.results[0].status, r2.json.results[0].status].sort();
    assert.equal(outcomes.includes("sent"), true);
    assert.equal(outcomes.filter((s) => s === "sent").length, 1);

    const customerInitiatedEmails = sentEmails.filter(
      (e) => e.to === user.email && e.subject === getRefundInitiatedSubject(order._id)
    );
    assert.equal(customerInitiatedEmails.length, 1);
    assert.ok(customerInitiatedEmails[0].html.includes("5–7 working days"));
    assert.ok(customerInitiatedEmails[0].html.includes("rfnd_notif_retry_1"));
    assert.ok(customerInitiatedEmails[0].html.includes(payId));
    assert.equal(stores.orders[0].refunds[0].notifications.initiated.status, "sent");
    assert.equal(stores.orders[0].refundNotificationNeedsAttention, false);
  });

  test("6. Customer order endpoints (/place, /update-shipping, GET /, /cancel) sanitize internal refund fields while admin routes keep them", async () => {
    const { token: userToken, user, order, payId, rzpOrderId } = await createPaidOrder({
      email: "sancheck@example.com",
      totalPrice: 500,
    });
    const { token: adminToken } = await seedUser({ email: "sanadm@example.com", mobile: "9000000203", isAdmin: true });

    // Attach sensitive internal refund & attempt metadata to order
    stores.orders[0].refundFailureReason = "SECRET_GATEWAY_FAILURE_DIAGNOSTIC";
    stores.orders[0].refundNotificationNeedsAttention = true;
    stores.orders[0].activeRefundAttempt = {
      attemptId: "refatt_secret_1",
      amount: 100,
      status: "uncertain",
      leaseToken: "SECRET_LEASE_TOKEN_XYZ",
      errorMessage: "SECRET_INTERNAL_TIMEOUT_TRACE",
    };
    stores.orders[0].refunds = [
      {
        refundId: "rfnd_san_1",
        attemptId: "refatt_secret_1",
        paymentId: payId,
        amount: 100,
        currency: "INR",
        status: "failed",
        failureReason: "GATEWAY_INTERNAL_CODE_500",
        notifications: {
          initiated: { status: "failed", lastError: "INTERNAL_SMTP_ERROR" },
          processed: { status: "not_sent" },
          failedAdmin: {
            status: "sent",
            deliveredRecipients: ["secret-ops@srigayathrireligious.com"],
            lastError: "SECRET_ALERT_LOG",
          },
        },
      },
    ];

    const assertSanitized = (o) => {
      assert.equal(o.refundFailureReason, undefined);
      assert.equal(o.refundNotificationNeedsAttention, undefined);
      assert.equal(o.activeRefundAttempt, undefined);
      assert.ok(Array.isArray(o.refunds) && o.refunds.length === 1);
      assert.equal(o.refunds[0].attemptId, undefined);
      assert.equal(o.refunds[0].failureReason, undefined);
      assert.equal(o.refunds[0].notifications?.failedAdmin?.deliveredRecipients, undefined);
      assert.equal(o.refunds[0].notifications?.failedAdmin?.lastError, undefined);
      assert.equal(o.refunds[0].notifications?.initiated?.lastError, undefined);
    };

    // 1. PUT /orders/:id/update-shipping
    const shipRes = await api("PUT", `/api/orders/${order._id}/update-shipping`, {
      token: userToken,
      body: { customerName: user.username, mobile: "9876543210", address: "22 Sanctum Road" },
    });
    assert.equal(shipRes.status, 200);
    assertSanitized(shipRes.json.order);

    // 2. POST /orders/place idempotent replay returns sanitized order
    const validSig = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${rzpOrderId}|${payId}`)
      .digest("hex");
    const replayRes = await api("POST", "/api/orders/place", {
      token: userToken,
      body: { razorpay_order_id: rzpOrderId, razorpay_payment_id: payId, razorpay_signature: validSig },
    });
    assert.equal(replayRes.status, 200);
    assertSanitized(replayRes.json.order);

    // 3. GET /orders returns sanitized orders
    const listRes = await api("GET", "/api/orders", { token: userToken });
    assert.equal(listRes.status, 200);
    assertSanitized(listRes.json[0]);

    // 4. PUT /orders/cancel/:id returns sanitized order
    const cancelRes = await api("PUT", `/api/orders/cancel/${order._id}`, { token: userToken });
    assert.equal(cancelRes.status, 200);
    assertSanitized(cancelRes.json.order);

    // 5. GET /api/orders/all (admin) keeps internal diagnostic fields intact
    const adminList = await api("GET", "/api/orders/all", { token: adminToken });
    assert.equal(adminList.status, 200);
    assert.equal(adminList.json[0].refundFailureReason, "SECRET_GATEWAY_FAILURE_DIAGNOSTIC");
    assert.equal(adminList.json[0].refunds[0].failureReason, "GATEWAY_INTERNAL_CODE_500");
    assert.deepEqual(adminList.json[0].refunds[0].notifications.failedAdmin.deliveredRecipients, [
      "secret-ops@srigayathrireligious.com",
    ]);
  });

  test("7. Webhook accepts both /api/payment/webhook and /api/payment/webhook/ raw body while rejecting invalid signatures", async () => {
    const user = await seedUser({ email: "trailwh@example.com", mobile: "9000000204" });
    const prod = await seedProduct({ name: "Conch Shell", price: 350, stock: 5 });
    const pendingOrder = await new Order({
      user: user.user._id,
      items: [{ productId: prod._id, name: prod.name, price: 350, quantity: 1 }],
      totalAmount: 350,
      customerName: user.user.username,
      mobile: "9000000204",
      address: "5 Temple St",
      status: "PendingPayment",
      razorpayOrderId: "order_trail_wh_1",
    }).save();

    const payloadRaw = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_trail_wh_1",
            order_id: "order_trail_wh_1",
            amount: 35000,
            currency: "INR",
          },
        },
      },
    });

    // Invalid signatures rejected on BOTH paths
    const bad1 = await api("POST", "/api/payment/webhook", {
      rawBody: payloadRaw,
      headers: { "x-razorpay-signature": "0000" },
    });
    const bad2 = await api("POST", "/api/payment/webhook/", {
      rawBody: payloadRaw,
      headers: { "x-razorpay-signature": "0000" },
    });
    assert.equal(bad1.status, 400);
    assert.equal(bad2.status, 400);

    // Valid signature succeeds on trailing-slash /api/payment/webhook/
    const okRes = await api("POST", "/api/payment/webhook/", {
      rawBody: payloadRaw,
      headers: { "x-razorpay-signature": signWebhook(payloadRaw) },
    });
    assert.equal(okRes.status, 200);
    const updatedOrder = stores.orders.find((o) => o._id.toString() === pendingOrder._id.toString());
    assert.equal(updatedOrder.status, "Pending");
    assert.equal(updatedOrder.capturedAmountPaise, 35000);
    assert.equal(updatedOrder.capturedCurrency, "INR");
  });

  test("8 & 9. PaymentMismatch captured bounds, ProcessingPayment/boolean guards, and retry-notification stage validation", async () => {
    const user = await seedUser({ email: "bounds@example.com", mobile: "9000000205" });
    const { token: adminToken } = await seedUser({ email: "boundsadm@example.com", mobile: "9000000206", isAdmin: true });
    const prod = await seedProduct({ name: "Idol", price: 500, stock: 5 });

    const mismatchOrder = await new Order({
      user: user.user._id,
      items: [{ productId: prod._id, name: prod.name, price: 500, quantity: 1 }],
      totalAmount: 500,
      customerName: user.user.username,
      mobile: "9000000205",
      address: "6 Temple St",
      status: "PendingPayment",
      razorpayOrderId: "order_mismatch_bounds_1",
    }).save();

    // Capture underpaid amount (40000 paise = ₹400 instead of ₹500)
    const mismatchWhRaw = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_mismatch_bounds_1",
            order_id: "order_mismatch_bounds_1",
            amount: 40000,
            currency: "INR",
          },
        },
      },
    });
    const whRes = await api("POST", "/api/payment/webhook", {
      rawBody: mismatchWhRaw,
      headers: { "x-razorpay-signature": signWebhook(mismatchWhRaw) },
    });
    assert.equal(whRes.status, 200);
    assert.equal(stores.orders[0].status, "PaymentMismatch");
    assert.equal(stores.orders[0].capturedAmountPaise, 40000);

    // Boolean amount rejected (400)
    const boolRes = await api("POST", `/api/payment/refund/${mismatchOrder._id}`, {
      token: adminToken,
      body: { amount: true },
    });
    assert.equal(boolRes.status, 400);

    // Exceeding captured ₹400 rejected (400)
    const overCapturedRes = await api("POST", `/api/payment/refund/${mismatchOrder._id}`, {
      token: adminToken,
      body: { amount: 450 },
    });
    assert.equal(overCapturedRes.status, 400);

    // Refunding exact captured ₹400 succeeds (200)
    const okCapRes = await api("POST", `/api/payment/refund/${mismatchOrder._id}`, {
      token: adminToken,
      body: { amount: 400 },
    });
    assert.equal(okCapRes.status, 200);
    assert.equal(stores.orders[0].refundAmount, 400);

    // retry-notification stage validation
    const badStage = await api("POST", `/api/payment/refund/${mismatchOrder._id}/retry-notification`, {
      token: adminToken,
      body: { stage: "bogus" },
    });
    assert.equal(badStage.status, 400);

    const mismatchedStage = await api("POST", `/api/payment/refund/${mismatchOrder._id}/retry-notification`, {
      token: adminToken,
      body: { stage: "processed" },
    });
    assert.equal(mismatchedStage.status, 400);

    // ProcessingPayment order rejected on refund initiation (409)
    const procOrder = await new Order({
      user: user.user._id,
      items: [{ productId: prod._id, name: prod.name, price: 200, quantity: 1 }],
      totalAmount: 200,
      customerName: user.user.username,
      mobile: "9000000205",
      address: "6 Temple St",
      status: "ProcessingPayment",
      razorpayOrderId: "order_proc_guard_1",
      razorpayPaymentId: "pay_proc_guard_1",
    }).save();
    const procRes = await api("POST", `/api/payment/refund/${procOrder._id}`, {
      token: adminToken,
      body: { amount: 200 },
    });
    assert.equal(procRes.status, 409);
  });

  test("10. Centralized Express error middleware returns clean JSON 500 without leaking stack traces or DB secrets", async () => {
    const { order } = await createPaidOrder({ email: "errhandler@example.com", totalPrice: 500 });
    const { token: adminToken } = await seedUser({ email: "erradm@example.com", mobile: "9000000207", isAdmin: true });

    const origFindById = Order.findById;
    Order.findById = () => Promise.reject(new Error("mongodb+srv://admin:SuperSecretPass@cluster0.example/db connection lost"));
    try {
      const [r1, r2, r3] = await Promise.all([
        api("POST", `/api/payment/refund/${order._id}`, { token: adminToken, body: { amount: 100 } }),
        api("POST", `/api/payment/refund/${order._id}/reconcile`, { token: adminToken }),
        api("POST", `/api/payment/refund/${order._id}/retry-notification`, { token: adminToken, body: {} }),
      ]);
      for (const r of [r1, r2, r3]) {
        assert.equal(r.status, 500);
        assert.equal(r.json?.message, "Internal server error");
        assert.equal(r.text.includes("SuperSecretPass"), false);
        assert.equal(r.text.includes("at "), false);
      }
    } finally {
      Order.findById = origFindById;
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Shipping Charges (< ₹1,000 => ₹50), Delivery Distance Bands & Pricing Integrity
// ---------------------------------------------------------------------------
describe("Shipping Charges, Delivery Estimates & Payment Integrity", () => {
  test("shipping calculator enforces exact ₹999 vs ₹1,000 vs ₹1,001 boundaries", () => {
    assert.equal(calculateShippingCharge(0), 0);
    assert.equal(calculateShippingCharge(450), 50);
    assert.equal(calculateShippingCharge(999), 50);
    assert.equal(calculateShippingCharge(1000), 0);
    assert.equal(calculateShippingCharge(1001), 0);
    assert.equal(calculateShippingCharge(1500), 0);

    const low = calculateOrderPricing([{ price: 450, quantity: 1 }]);
    assert.deepEqual(
      { subtotal: low.subtotal, shippingCharge: low.shippingCharge, totalAmount: low.totalAmount },
      { subtotal: 450, shippingCharge: 50, totalAmount: 500 }
    );

    const edge999 = calculateOrderPricing([{ price: 999, quantity: 1 }]);
    assert.deepEqual(
      { subtotal: edge999.subtotal, shippingCharge: edge999.shippingCharge, totalAmount: edge999.totalAmount },
      { subtotal: 999, shippingCharge: 50, totalAmount: 1049 }
    );

    const edge1000 = calculateOrderPricing([{ price: 500, quantity: 2 }]);
    assert.deepEqual(
      { subtotal: edge1000.subtotal, shippingCharge: edge1000.shippingCharge, totalAmount: edge1000.totalAmount },
      { subtotal: 1000, shippingCharge: 0, totalAmount: 1000 }
    );

    const edge1001 = calculateOrderPricing([{ price: 1001, quantity: 1 }]);
    assert.deepEqual(
      { subtotal: edge1001.subtotal, shippingCharge: edge1001.shippingCharge, totalAmount: edge1001.totalAmount },
      { subtotal: 1001, shippingCharge: 0, totalAmount: 1001 }
    );
  });

  test("classifyDeliveryZone and validateStateDistrict map all 5 zones, enforce state/district pairing, and reject mismatches", () => {
    // Nearby Tamil Nadu & Karaikal districts (3–5 days)
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Nagapattinam" }).zone, "nagapattinam_nearby");
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Nagapattinam" }).label, "3–5 days");
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Mayiladuthurai" }).zone, "nagapattinam_nearby");
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Tiruvarur" }).zone, "nagapattinam_nearby");
    assert.equal(classifyDeliveryZone({ state: "  tamil   nadu ", district: "  tiruvarur " }).zone, "nagapattinam_nearby");
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Thanjavur" }).zone, "nagapattinam_nearby");
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Cuddalore" }).zone, "nagapattinam_nearby");
    assert.equal(classifyDeliveryZone({ state: "Puducherry", district: "Karaikal" }).zone, "nagapattinam_nearby");

    // Rest of Tamil Nadu (5–7 days), including naming/whitespace variations
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Chennai" }).zone, "tamil_nadu");
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Chennai" }).label, "5–7 days");
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Trichy" }).district, "TIRUCHIRAPPALLI");
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Tuticorin" }).district, "THOOTHUKUDI");
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Thoothukudi" }).district, "THOOTHUKUDI");
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu" }).zone, "tamil_nadu");

    // Nearby States (6–8 days)
    assert.equal(classifyDeliveryZone({ state: "Kerala", district: "Ernakulam" }).zone, "nearby_states");
    assert.equal(classifyDeliveryZone({ state: "Karnataka", district: "Bengaluru Urban" }).zone, "nearby_states");
    assert.equal(classifyDeliveryZone({ state: "Karnataka", district: "Bengaluru" }).label, "6–8 days");
    assert.equal(classifyDeliveryZone({ state: "Andhra Pradesh", district: "Vijayawada" }).zone, "nearby_states");
    assert.equal(classifyDeliveryZone({ state: "Telangana", district: "Hyderabad" }).zone, "nearby_states");
    assert.equal(classifyDeliveryZone({ state: "Pondicherry", district: "Pondicherry" }).zone, "nearby_states");
    assert.equal(classifyDeliveryZone({ state: "Pondicherry", district: "Puducherry" }).district, "PUDUCHERRY");

    // Other Indian States (8–12 days)
    assert.equal(classifyDeliveryZone({ state: "Maharashtra", district: "Mumbai" }).zone, "other_states");
    assert.equal(classifyDeliveryZone({ state: "Maharashtra", district: "Mumbai" }).label, "8–12 days");
    assert.equal(classifyDeliveryZone({ state: "NCT of Delhi", district: "New Delhi" }).zone, "other_states");
    assert.equal(classifyDeliveryZone({ state: "Orissa", district: "Khordha" }).zone, "other_states");

    // Remote Locations (11–15 days)
    assert.equal(classifyDeliveryZone({ state: "Assam", district: "Kamrup Metro" }).zone, "remote");
    assert.equal(classifyDeliveryZone({ state: "Assam", district: "Kamrup Metro" }).label, "11–15 days");
    assert.equal(classifyDeliveryZone({ state: "Andaman and Nicobar Islands", district: "South Andamans" }).zone, "remote");
    assert.equal(classifyDeliveryZone({ state: "Andaman and Nicobar Islands", district: "South Andamans" }).label, "11–15 days");
    assert.equal(classifyDeliveryZone({ state: "Lakshadweep" }).zone, "remote");
    assert.equal(classifyDeliveryZone({ state: "Ladakh" }).zone, "remote");
    assert.equal(classifyDeliveryZone({ state: "Jammu & Kashmir" }).zone, "remote");
    assert.equal(classifyDeliveryZone({ state: "Arunachal Pradesh" }).zone, "remote");
    assert.equal(classifyDeliveryZone({ state: "Mizoram" }).zone, "remote");

    // Strict State + District pairing validation (never misclassifies cross-state or invalid districts)
    assert.equal(classifyDeliveryZone({ state: "Maharashtra", district: "Nagapattinam" }), null);
    assert.equal(classifyDeliveryZone({ state: "Tamil Nadu", district: "Karaikal" }), null);
    assert.equal(classifyDeliveryZone({ state: "Karnataka", district: "Chennai" }), null);
    assert.equal(classifyDeliveryZone({ state: "Kerala", district: "NonexistentDistrict" }), null);
    assert.equal(classifyDeliveryZone({ district: "Nagapattinam" }), null);
    assert.equal(validateStateDistrict({ state: "Tamil Nadu", district: "Karaikal" }).reason, "INVALID_DISTRICT");
    assert.equal(validateStateDistrict({ district: "Nagapattinam" }).reason, "INVALID_DISTRICT");
    assert.equal(classifyDeliveryZone({ state: "UnknownState" }), null);
    assert.equal(classifyDeliveryZone({}), null);
  });

  test("delivery-zones and delivery-estimate resolve verified India PIN dataset mappings, enforce state/district pairing, and handle edge cases without guessing", async () => {
    const { token } = await seedUser({ email: "dist@example.com", mobile: "9000000201" });

    // 0. Configurable zone catalog available unauthenticated
    const zonesRes = await api("GET", "/api/orders/delivery-zones");
    assert.equal(zonesRes.status, 200);
    assert.equal(zonesRes.json.origin.pincode, "611111");
    assert.equal(zonesRes.json.zones.length, 5);
    assert.equal(zonesRes.json.states.length, 36);
    assert.ok(zonesRes.json.districtsByState["TAMIL NADU"].includes("NAGAPATTINAM"));
    assert.ok(zonesRes.json.districtsByState["TAMIL NADU"].includes("THOOTHUKUDI"));

    // 1. Invalid PIN, invalid state, and mismatched state/district combinations rejected with HTTP 400
    const badPin = await api("POST", "/api/orders/delivery-estimate", { token, body: { pincode: "00123" } });
    assert.equal(badPin.status, 400);
    assert.equal(badPin.json.reason, "INVALID_PINCODE");

    const badState = await api("POST", "/api/orders/delivery-estimate", { body: { state: "Atlantis" } });
    assert.equal(badState.status, 400);
    assert.equal(badState.json.reason, "INVALID_STATE");

    const mismatchedCombo = await api("POST", "/api/orders/delivery-estimate", {
      body: { pincode: "999999", state: "Maharashtra", district: "Nagapattinam" },
    });
    assert.equal(mismatchedCombo.status, 400);
    assert.equal(mismatchedCombo.json.available, false);
    assert.equal(mismatchedCombo.json.reason, "INVALID_DISTRICT");
    assert.equal(mismatchedCombo.json.zone, null);

    const crossUtCombo = await api("POST", "/api/orders/delivery-estimate", {
      body: { state: "Tamil Nadu", district: "Karaikal" },
    });
    assert.equal(crossUtCombo.status, 400);
    assert.equal(crossUtCombo.json.reason, "INVALID_DISTRICT");

    const fakeDistrictCombo = await api("POST", "/api/orders/delivery-estimate", {
      body: { state: "Kerala", district: "AtlantisDistrict" },
    });
    assert.equal(fakeDistrictCombo.status, 400);
    assert.equal(fakeDistrictCombo.json.reason, "INVALID_DISTRICT");

    const districtWithoutState = await api("POST", "/api/orders/delivery-estimate", {
      body: { district: "Nagapattinam" },
    });
    assert.equal(districtWithoutState.status, 400);
    assert.equal(districtWithoutState.json.reason, "INVALID_DISTRICT");

    // 2. Missing destination returns clean guidance + fallback flag
    const missingDest = await api("POST", "/api/orders/delivery-estimate", { body: {} });
    assert.equal(missingDest.status, 200);
    assert.equal(missingDest.json.available, false);
    assert.equal(missingDest.json.reason, "MISSING_DESTINATION");
    assert.equal(missingDest.json.canSelectLocationFallback, true);

    // 3. Expanded verified offline PIN-code dataset checks across all 5 zones & naming variations
    clearPincodeCache();
    const verifiedPinCases = [
      // Nagapattinam & nearby districts (3–5 days)
      ["611111", "nagapattinam_nearby", "3–5 days", "NAGAPATTINAM", "TAMIL NADU"],
      ["609001", "nagapattinam_nearby", "3–5 days", "MAYILADUTHURAI", "TAMIL NADU"],
      ["610001", "nagapattinam_nearby", "3–5 days", "THIRUVARUR", "TAMIL NADU"],
      ["613001", "nagapattinam_nearby", "3–5 days", "THANJAVUR", "TAMIL NADU"],
      ["607001", "nagapattinam_nearby", "3–5 days", "CUDDALORE", "TAMIL NADU"],
      ["609602", "nagapattinam_nearby", "3–5 days", "KARAIKAL", "PUDUCHERRY"],
      // Rest of Tamil Nadu (5–7 days) + district naming variation (Tuticorin -> THOOTHUKUDI)
      ["600001", "tamil_nadu", "5–7 days", "CHENNAI", "TAMIL NADU"],
      ["641001", "tamil_nadu", "5–7 days", "COIMBATORE", "TAMIL NADU"],
      ["625001", "tamil_nadu", "5–7 days", "MADURAI", "TAMIL NADU"],
      ["628001", "tamil_nadu", "5–7 days", "THOOTHUKUDI", "TAMIL NADU"],
      ["629001", "tamil_nadu", "5–7 days", "KANNIYAKUMARI", "TAMIL NADU"],
      // Nearby states (6–8 days): Kerala, Karnataka, Andhra Pradesh, Telangana, Puducherry (non-Karaikal)
      ["682001", "nearby_states", "6–8 days", "ERNAKULAM", "KERALA"],
      ["560001", "nearby_states", "6–8 days", "BENGALURU URBAN", "KARNATAKA"],
      ["520001", "nearby_states", "6–8 days", "NTR", "ANDHRA PRADESH"],
      ["500001", "nearby_states", "6–8 days", "HYDERABAD", "TELANGANA"],
      ["605001", "nearby_states", "6–8 days", "PUDUCHERRY", "PUDUCHERRY"],
      // Other Indian states (8–12 days)
      ["400001", "other_states", "8–12 days", "MUMBAI", "MAHARASHTRA"],
      ["110001", "other_states", "8–12 days", "NEW DELHI", "DELHI"],
      ["700001", "other_states", "8–12 days", "KOLKATA", "WEST BENGAL"],
      ["380001", "other_states", "8–12 days", "AHMADABAD", "GUJARAT"],
      ["751001", "other_states", "8–12 days", "KHORDHA", "ODISHA"],
      ["226001", "other_states", "8–12 days", "LUCKNOW", "UTTAR PRADESH"],
      // Remote locations (11–15 days): Islands, Himalayan & North-Eastern states
      ["744101", "remote", "11–15 days", "SOUTH ANDAMANS", "ANDAMAN AND NICOBAR ISLANDS"],
      ["682555", "remote", "11–15 days", "LAKSHADWEEP DISTRICT", "LAKSHADWEEP"],
      ["194101", "remote", "11–15 days", "LEH LADAKH", "LADAKH"],
      ["190001", "remote", "11–15 days", "SRINAGAR", "JAMMU AND KASHMIR"],
      ["791111", "remote", "11–15 days", "PAPUM PARE", "ARUNACHAL PRADESH"],
      ["781001", "remote", "11–15 days", "KAMRUP METRO", "ASSAM"],
      ["795001", "remote", "11–15 days", "IMPHAL WEST", "MANIPUR"],
      ["793001", "remote", "11–15 days", "EAST KHASI HILLS", "MEGHALAYA"],
      ["796001", "remote", "11–15 days", "AIZAWL", "MIZORAM"],
      ["797001", "remote", "11–15 days", "KOHIMA", "NAGALAND"],
      ["737101", "remote", "11–15 days", "EAST DISTRICT", "SIKKIM"],
      ["799002", "remote", "11–15 days", "WEST TRIPURA", "TRIPURA"],
    ];

    for (const [pin, expZone, expLabel, expDistrict, expState] of verifiedPinCases) {
      const est = await estimateDeliveryFromVelankanni({ pincode: pin });
      assert.equal(est.available, true, `PIN ${pin} failed`);
      assert.equal(est.zone, expZone);
      assert.equal(est.label, expLabel);
      assert.equal(est.district, expDistrict);
      assert.equal(est.state, expState);
      assert.equal(est.isApproximate, true);
      assert.equal(est.source, "pincode_dataset");
    }

    // Representative HTTP endpoint checks across all 5 zones (within 30 req/min rate limit)
    for (const [pin, expZone, expLabel] of [
      ["611111", "nagapattinam_nearby", "3–5 days"],
      ["600001", "tamil_nadu", "5–7 days"],
      ["628001", "tamil_nadu", "5–7 days"],
      ["560001", "nearby_states", "6–8 days"],
      ["400001", "other_states", "8–12 days"],
      ["796001", "remote", "11–15 days"],
    ]) {
      const r = await api("POST", "/api/orders/delivery-estimate", { body: { pincode: pin } });
      assert.equal(r.status, 200, `HTTP PIN ${pin} failed`);
      assert.equal(r.json.zone, expZone);
      assert.equal(r.json.label, expLabel);
    }

    // 4. Unknown valid 6-digit PIN never guesses by leading digits and prompts state/district fallback
    const unknownRes = await api("POST", "/api/orders/delivery-estimate", {
      token,
      body: { pincode: "999999" },
    });
    assert.equal(unknownRes.status, 200);
    assert.equal(unknownRes.json.available, false);
    assert.equal(unknownRes.json.reason, "UNKNOWN_PINCODE");
    assert.equal(unknownRes.json.label, null);
    assert.equal(unknownRes.json.canSelectLocationFallback, true);

    // 5. Unknown PIN + valid State/District fallback across different regions (including case/whitespace variations)
    const unknownWithFallback = await api("POST", "/api/orders/delivery-estimate", {
      token,
      body: { pincode: "999999", state: "  tamil   nadu ", district: " tiruvarur " },
    });
    assert.equal(unknownWithFallback.status, 200);
    assert.equal(unknownWithFallback.json.available, true);
    assert.equal(unknownWithFallback.json.zone, "nagapattinam_nearby");
    assert.equal(unknownWithFallback.json.label, "3–5 days");
    assert.equal(unknownWithFallback.json.district, "THIRUVARUR");
    assert.equal(unknownWithFallback.json.source, "state_district_fallback");

    // Unknown PIN + Maharashtra/Mumbai and Assam/Kamrup Metro fallbacks via direct estimator
    // Unknown PIN + Maharashtra/Mumbai, Tamil Nadu/Nagapattinam, and Assam/Kamrup Metro fallbacks
    const tnNagapattinamFallback = await api("POST", "/api/orders/delivery-estimate", {
      body: { pincode: "999999", state: "Tamil Nadu", district: "Nagapattinam" },
    });
    assert.equal(tnNagapattinamFallback.status, 200);
    assert.equal(tnNagapattinamFallback.json.available, true);
    assert.equal(tnNagapattinamFallback.json.zone, "nagapattinam_nearby");
    assert.equal(tnNagapattinamFallback.json.label, "3–5 days");
    assert.equal(tnNagapattinamFallback.json.district, "NAGAPATTINAM");
    assert.equal(tnNagapattinamFallback.json.source, "state_district_fallback");

    const mahFallback = await estimateDeliveryFromVelankanni({ pincode: "999999", state: "Maharashtra", district: "Mumbai" });
    assert.equal(mahFallback.available, true);
    assert.equal(mahFallback.zone, "other_states");
    assert.equal(mahFallback.label, "8–12 days");
    assert.equal(mahFallback.district, "MUMBAI");

    const assamFallback = await estimateDeliveryFromVelankanni({ pincode: "999999", state: "Assam", district: "Kamrup Metro" });
    assert.equal(assamFallback.available, true);
    assert.equal(assamFallback.zone, "remote");
    assert.equal(assamFallback.label, "11–15 days");
    assert.equal(assamFallback.district, "KAMRUP METRO");

    // 6. Unknown PIN with invalid/mismatched State or District -> INVALID_DISTRICT / INVALID_STATE
    const staleOldDistrict = await api("POST", "/api/orders/delivery-estimate", {
      body: { pincode: "999999", state: "Maharashtra", district: "Nagapattinam" },
    });
    assert.equal(staleOldDistrict.status, 400);
    assert.equal(staleOldDistrict.json.reason, "INVALID_DISTRICT");

    // 7. Recognised valid PIN (600001 = Chennai, TN, 5–7 days) completely ignores fallback fields even if mismatched or invalid
    for (const overrideFields of [
      { state: "Maharashtra", district: "Mumbai" },
      { state: "Tamil Nadu", district: "Mumbai" },
      { state: "Maharashtra", district: "Nagapattinam" },
      { state: "Atlantis", district: "FakeDistrict" },
      { district: "Nagapattinam" },
    ]) {
      const res = await estimateDeliveryFromVelankanni({ pincode: "600001", ...overrideFields });
      assert.equal(res.available, true);
      assert.equal(res.zone, "tamil_nadu");
      assert.equal(res.label, "5–7 days");
      assert.equal(res.district, "CHENNAI");
      assert.equal(res.state, "TAMIL NADU");
      assert.equal(res.source, "pincode_dataset");
    }

    const httpPinOverrides = await api("POST", "/api/orders/delivery-estimate", {
      body: { pincode: "600001", state: "Tamil Nadu", district: "Mumbai" },
    });
    assert.equal(httpPinOverrides.status, 200);
    assert.equal(httpPinOverrides.json.available, true);
    assert.equal(httpPinOverrides.json.district, "CHENNAI");
    assert.equal(httpPinOverrides.json.state, "TAMIL NADU");
    assert.equal(httpPinOverrides.json.source, "pincode_dataset");

    // 8. Missing PIN + State/District direct selection resolves cleanly
    const stateOnly = await api("POST", "/api/orders/delivery-estimate", {
      body: { state: "Kerala", district: "Ernakulam" },
    });
    assert.equal(stateOnly.status, 200);
    assert.equal(stateOnly.json.available, true);
    assert.equal(stateOnly.json.zone, "nearby_states");
    assert.equal(stateOnly.json.label, "6–8 days");
    assert.equal(stateOnly.json.source, "state_district_selection");

    // 7. Cache hit & provider error safety via test hook
    let lookupCalls = 0;
    setPincodeLookupProvider(async (pin) => {
      lookupCalls += 1;
      assert.equal(pin, "600001");
      return { found: true, district: "CHENNAI", state: "TAMIL NADU" };
    });
    const cachedFirst = await api("POST", "/api/orders/delivery-estimate", { body: { pincode: "600001" } });
    const cachedSecond = await api("POST", "/api/orders/delivery-estimate", { body: { pincode: "600001" } });
    assert.equal(cachedFirst.json.label, "5–7 days");
    assert.equal(cachedSecond.json.label, "5–7 days");
    assert.equal(lookupCalls, 1);

    setPincodeLookupProvider(async () => {
      throw new Error("Simulated lookup error");
    });
    const errRes = await api("POST", "/api/orders/delivery-estimate", {
      token,
      body: { pincode: "110001" },
    });
    assert.equal(errRes.status, 200);
    assert.equal(errRes.json.available, false);
    assert.equal(errRes.json.reason, "UNAVAILABLE");
    assert.equal(errRes.json.canSelectLocationFallback, true);
  });

  test("checkout rejects manipulated totals, persists offline zone & State/District fallback orders end-to-end across DB, customer/admin histories, and confirmation emails", async () => {
    const waitForEmail = async (predicate) => {
      for (let i = 0; i < 25; i += 1) {
        const hit = sentEmails.find(predicate);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 10));
      }
      return null;
    };

    const { token, user: customer } = await seedUser({ email: "ship-cust@example.com", mobile: "9000000202" });
    const { token: adminToken } = await seedUser({ email: "shipadmin@example.com", mobile: "9000000203", isAdmin: true });

    const p999 = seedProduct({ name: "Bronze Bell", price: 999, mrp: 1100, stock: 10 });
    const p1 = seedProduct({ name: "Mini Rosary", price: 1, mrp: 10, stock: 10 });

    // 1. Tampered totals & shipping enforcement (< ₹1,000 => ₹50 shipping)
    await api("POST", "/api/cart/add", { token, body: { productId: p999._id, quantity: 1 } });
    const cartLow = await api("GET", "/api/cart", { token });
    assert.equal(cartLow.json.subtotal, 999);
    assert.equal(cartLow.json.shippingCharge, 50);
    assert.equal(cartLow.json.totalAmount, 1049);

    const tamperedExpected = await api("POST", "/api/payment/create-order", {
      token,
      body: { pincode: "600001", expectedTotalAmount: 999 },
    });
    assert.equal(tamperedExpected.status, 400);

    // 2. Full checkout with unknown PIN + valid nearby-district fallback (Thiruvarur, Tamil Nadu)
    sentEmails.length = 0;
    const createNearbyFallback = await api("POST", "/api/payment/create-order", {
      token,
      body: {
        pincode: "999999",
        state: "Tamil Nadu",
        district: "Thiruvarur",
        expectedSubtotal: 999,
        expectedShippingCharge: 50,
        expectedTotalAmount: 1049,
      },
    });
    assert.equal(createNearbyFallback.status, 200);
    assert.equal(lastRazorpayCreateOrderOpts.amount, 104900);
    assert.equal(createNearbyFallback.json.deliveryEstimate.status, "calculated");
    assert.equal(createNearbyFallback.json.deliveryEstimate.zone, "nagapattinam_nearby");
    assert.equal(createNearbyFallback.json.deliveryEstimate.zoneName, "Nagapattinam & Nearby Districts");
    assert.equal(createNearbyFallback.json.deliveryEstimate.label, "3–5 days");
    assert.equal(createNearbyFallback.json.deliveryEstimate.district, "THIRUVARUR");
    assert.equal(createNearbyFallback.json.deliveryEstimate.state, "TAMIL NADU");
    assert.equal(createNearbyFallback.json.deliveryEstimate.source, "state_district_fallback");

    const sigNearby = signPayment(createNearbyFallback.json.orderId, "pay_fallback_nearby_1");
    const placeNearby = await api("POST", "/api/orders/place", {
      token,
      body: {
        razorpay_order_id: createNearbyFallback.json.orderId,
        razorpay_payment_id: "pay_fallback_nearby_1",
        razorpay_signature: sigNearby,
      },
    });
    assert.equal(placeNearby.status, 200);
    const nearbyOrderId = placeNearby.json.order._id;
    assert.equal(placeNearby.json.order.deliveryEstimate.zone, "nagapattinam_nearby");
    assert.equal(placeNearby.json.order.deliveryEstimate.label, "3–5 days");
    assert.equal(placeNearby.json.order.deliveryEstimate.district, "THIRUVARUR");

    // Verify DB snapshot directly
    const dbNearby = stores.orders.find((o) => String(o._id) === String(nearbyOrderId));
    assert.ok(dbNearby);
    assert.equal(dbNearby.deliveryEstimate.status, "calculated");
    assert.equal(dbNearby.deliveryEstimate.zoneName, "Nagapattinam & Nearby Districts");
    assert.equal(dbNearby.deliveryEstimate.label, "3–5 days");

    // Verify customer email and admin alert contain fallback delivery zone & estimate disclaimer
    const nearbyCustMail = await waitForEmail((e) => e.to === customer.email && e.subject.includes(nearbyOrderId.slice(-6)));
    assert.ok(nearbyCustMail, "Customer receipt email was sent for nearby fallback order");
    assert.ok(nearbyCustMail.html.includes("3–5 days"));
    assert.ok(nearbyCustMail.html.includes("Nagapattinam &amp; Nearby Districts"));
    assert.ok(nearbyCustMail.html.includes("Thiruvarur, Tamil Nadu"));
    assert.ok(nearbyCustMail.html.includes("Estimate, not guaranteed"));

    const nearbyAdminMail = await waitForEmail((e) => e.to !== customer.email && e.subject.includes(nearbyOrderId.slice(-6)));
    assert.ok(nearbyAdminMail, "Admin alert email was sent for nearby fallback order");
    assert.ok(nearbyAdminMail.html.includes("3–5 days"));
    assert.ok(nearbyAdminMail.html.includes("Nagapattinam &amp; Nearby Districts"));

    // 3. Full checkout with unknown PIN + valid remote-location fallback (Kamrup Metro, Assam), free shipping at ₹1,000
    sentEmails.length = 0;
    await api("POST", "/api/cart/add", { token, body: { productId: p999._id, quantity: 1 } });
    await api("POST", "/api/cart/add", { token, body: { productId: p1._id, quantity: 1 } });
    const createRemoteFallback = await api("POST", "/api/payment/create-order", {
      token,
      body: {
        pincode: "999999",
        state: "Assam",
        district: "Kamrup Metro",
        expectedSubtotal: 1000,
        expectedShippingCharge: 0,
        expectedTotalAmount: 1000,
      },
    });
    assert.equal(createRemoteFallback.status, 200);
    assert.equal(lastRazorpayCreateOrderOpts.amount, 100000);
    assert.equal(createRemoteFallback.json.deliveryEstimate.status, "calculated");
    assert.equal(createRemoteFallback.json.deliveryEstimate.zone, "remote");
    assert.equal(createRemoteFallback.json.deliveryEstimate.zoneName, "Remote Locations");
    assert.equal(createRemoteFallback.json.deliveryEstimate.label, "11–15 days");
    assert.equal(createRemoteFallback.json.deliveryEstimate.district, "KAMRUP METRO");
    assert.equal(createRemoteFallback.json.deliveryEstimate.state, "ASSAM");

    const sigRemote = signPayment(createRemoteFallback.json.orderId, "pay_fallback_remote_1");
    const placeRemote = await api("POST", "/api/orders/place", {
      token,
      body: {
        razorpay_order_id: createRemoteFallback.json.orderId,
        razorpay_payment_id: "pay_fallback_remote_1",
        razorpay_signature: sigRemote,
      },
    });
    assert.equal(placeRemote.status, 200);
    const remoteOrderId = placeRemote.json.order._id;

    // Customer & admin order histories retain both fallback estimates accurately
    const custHistory = await api("GET", "/api/orders", { token });
    assert.equal(custHistory.status, 200);
    const custRemote = custHistory.json.find((o) => String(o._id) === String(remoteOrderId));
    const custNearby = custHistory.json.find((o) => String(o._id) === String(nearbyOrderId));
    assert.equal(custNearby.deliveryEstimate.label, "3–5 days");
    assert.equal(custNearby.deliveryEstimate.zone, "nagapattinam_nearby");
    assert.equal(custRemote.deliveryEstimate.label, "11–15 days");
    assert.equal(custRemote.deliveryEstimate.zone, "remote");

    const adminHistory = await api("GET", "/api/orders/all", { token: adminToken });
    assert.equal(adminHistory.status, 200);
    const adminRemote = adminHistory.json.find((o) => String(o._id) === String(remoteOrderId));
    const adminNearby = adminHistory.json.find((o) => String(o._id) === String(nearbyOrderId));
    assert.equal(adminNearby.deliveryEstimate.label, "3–5 days");
    assert.equal(adminNearby.deliveryEstimate.zoneName, "Nagapattinam & Nearby Districts");
    assert.equal(adminRemote.deliveryEstimate.label, "11–15 days");
    assert.equal(adminRemote.deliveryEstimate.zoneName, "Remote Locations");

    const remoteCustMail = await waitForEmail((e) => e.to === customer.email && e.subject.includes(remoteOrderId.slice(-6)));
    assert.ok(remoteCustMail);
    assert.ok(remoteCustMail.html.includes("11–15 days"));
    assert.ok(remoteCustMail.html.includes("Remote Locations"));
    assert.ok(remoteCustMail.html.includes("Kamrup Metro, Assam"));

    // 4. Invalid State/District combination with unknown PIN during checkout never creates an incorrectly classified estimate
    await api("POST", "/api/cart/add", { token, body: { productId: p1._id, quantity: 1 } });
    const createInvalidCombo = await api("POST", "/api/payment/create-order", {
      token,
      body: {
        pincode: "999999",
        state: "Maharashtra",
        district: "Nagapattinam",
        expectedTotalAmount: 51,
      },
    });
    assert.equal(createInvalidCombo.status, 200);
    assert.equal(createInvalidCombo.json.deliveryEstimate.status, "unavailable");
    assert.equal(createInvalidCombo.json.deliveryEstimate.reason, "INVALID_DISTRICT");
    assert.equal(createInvalidCombo.json.deliveryEstimate.zone, undefined);
    assert.equal(createInvalidCombo.json.deliveryEstimate.label, undefined);

    // 5. Recognised PIN 600001 during checkout completely ignores mismatched or invalid fallback State/District fields
    const createPinWithBadFallback = await api("POST", "/api/payment/create-order", {
      token,
      body: {
        pincode: "600001",
        state: "Tamil Nadu",
        district: "Mumbai",
        expectedTotalAmount: 51,
      },
    });
    assert.equal(createPinWithBadFallback.status, 200);
    assert.equal(createPinWithBadFallback.json.deliveryEstimate.status, "calculated");
    assert.equal(createPinWithBadFallback.json.deliveryEstimate.zone, "tamil_nadu");
    assert.equal(createPinWithBadFallback.json.deliveryEstimate.label, "5–7 days");
    assert.equal(createPinWithBadFallback.json.deliveryEstimate.district, "CHENNAI");
    assert.equal(createPinWithBadFallback.json.deliveryEstimate.state, "TAMIL NADU");
    assert.equal(createPinWithBadFallback.json.deliveryEstimate.source, "pincode_dataset");
  });
});

describe("Admin-Only Homepage Management & Dynamic Hero/Category Settings", () => {
  const defaultCatsPayload = [
    { category: "Rosaries", visible: true, order: 0 },
    { category: "Statues", visible: true, order: 1 },
    { category: "Photos", visible: true, order: 2 },
    { category: "Cross", visible: true, order: 3 },
    { category: "Keychain", visible: true, order: 4 },
    { category: "Others", visible: true, order: 5 },
    { category: "Lights", visible: false, order: 6 },
    { category: "Bangles", visible: false, order: 7 },
    { category: "Chains", visible: false, order: 8 },
  ];

  test("rejects unauthenticated and non-admin access while returning safe public settings", async () => {
    const { token: custToken } = await seedUser({ email: "cust-home@test.com", mobile: "9333300001", isAdmin: false });

    const noAuthGet = await api("GET", "/api/homepage/admin");
    assert.equal(noAuthGet.status, 401);

    const custGet = await api("GET", "/api/homepage/admin", { token: custToken });
    assert.equal(custGet.status, 403);

    const custPreview = await api("POST", "/api/homepage/admin/preview", {
      token: custToken,
      body: { heroMode: "new_arrivals", heroLabel: "New", carouselEnabled: true, slideCount: 4, categories: defaultCatsPayload },
    });
    assert.equal(custPreview.status, 403);

    const custPut = await api("PUT", "/api/homepage/admin", {
      token: custToken,
      body: { heroMode: "new_arrivals", heroLabel: "New", carouselEnabled: true, slideCount: 4, categories: defaultCatsPayload },
    });
    assert.equal(custPut.status, 403);

    const custReset = await api("POST", "/api/homepage/admin/reset", { token: custToken });
    assert.equal(custReset.status, 403);

    const pub = await api("GET", "/api/homepage");
    assert.equal(pub.status, 200);
    assert.equal(pub.json.settings.heroMode, "featured");
    assert.equal(pub.json.resolved.categories.length, 6);
    assert.equal(pub.json.settings.updatedBy, undefined);
  });

  test("supports featured product mode, carousel/slide settings, preview without save, publish persistence, and reset", async () => {
    const { token: adminToken } = await seedUser({ email: "admin-home@test.com", mobile: "9333300002", isAdmin: true });

    const p1 = await seedProduct({ name: "Olive Wood Rosary", category: "Rosaries", subcategory: "wood rosary", price: 220, mrp: 280, stock: 10 });
    const p2 = await seedProduct({ name: "Velankanni Statue", category: "Statues", subcategory: "fibre statues", price: 1800, mrp: 2100, stock: 5 });
    const pInactive = await seedProduct({ name: "Discontinued Frame", category: "Photos", subcategory: "wood framed photos", price: 400, mrp: 500, stock: 2 });
    stores.products[2].isActive = false;

    // Preview does not persist changes
    const previewRes = await api("POST", "/api/homepage/admin/preview", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: p2._id.toString(),
        heroLabel: "Shrine Exclusive",
        carouselEnabled: false,
        slideCount: 4,
        categories: defaultCatsPayload,
      },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.json.resolved.heroSlides.length, 1);
    assert.equal(previewRes.json.resolved.heroSlides[0]._id, p2._id.toString());
    assert.equal(previewRes.json.resolved.heroLabel, "Shrine Exclusive");
    assert.equal(stores.homepageSettings.length, 0);

    // Reject inactive, unknown, and malformed featured product IDs
    const badInactive = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: pInactive._id.toString(),
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: defaultCatsPayload,
      },
    });
    assert.equal(badInactive.status, 400);

    const badFormat = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: "not-an-object-id",
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: defaultCatsPayload,
      },
    });
    assert.equal(badFormat.status, 400);

    const missingProduct = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: new mongoose.Types.ObjectId().toString(),
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: defaultCatsPayload,
      },
    });
    assert.equal(missingProduct.status, 400);

    // Save & publish persisted configuration
    const saveRes = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: p2._id.toString(),
        heroLabel: "Basilica Spotlight",
        carouselEnabled: true,
        slideCount: 2,
        categories: defaultCatsPayload,
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.resolved.heroSlides[0]._id, p2._id.toString());
    assert.equal(saveRes.json.resolved.heroSlides[1]._id, p1._id.toString());

    const pubAfterSave = await api("GET", "/api/homepage");
    assert.equal(pubAfterSave.status, 200);
    assert.equal(pubAfterSave.json.resolved.heroLabel, "Basilica Spotlight");
    assert.equal(pubAfterSave.json.resolved.heroSlides.length, 2);
    assert.equal(pubAfterSave.json.resolved.heroSlides[0]._id, p2._id.toString());

    // Restore defaults
    const resetRes = await api("POST", "/api/homepage/admin/reset", { token: adminToken });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.settings.heroMode, "featured");
    assert.equal(resetRes.json.settings.featuredProductId, null);
    assert.equal(resetRes.json.settings.heroLabel, "Featured Product");
    assert.equal(resetRes.json.settings.slideCount, 6);
  });

  test("new_arrivals sorts by createdAt descending and excludes inactive products", async () => {
    const { token: adminToken } = await seedUser({ email: "admin-new@test.com", mobile: "9333300003", isAdmin: true });

    const older = await seedProduct({ name: "Older Cross", category: "Cross", subcategory: "steel cross", price: 120, mrp: 150, stock: 5 });
    const newer = await seedProduct({ name: "Newest Rosary", category: "Rosaries", subcategory: "chain rosary", price: 240, mrp: 300, stock: 5 });
    const newestInactive = await seedProduct({ name: "Newest Inactive Statue", category: "Statues", subcategory: "ceramic statues", price: 500, mrp: 600, stock: 5 });

    stores.products[0].createdAt = new Date("2026-10-01T10:00:00Z");
    stores.products[1].createdAt = new Date("2026-11-15T10:00:00Z");
    stores.products[2].createdAt = new Date("2026-12-01T10:00:00Z");
    stores.products[2].isActive = false;

    const saveRes = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "new_arrivals",
        featuredProductId: null,
        heroLabel: "New Arrival",
        carouselEnabled: true,
        slideCount: 2,
        categories: defaultCatsPayload,
      },
    });
    assert.equal(saveRes.status, 200);
    const slides = saveRes.json.resolved.heroSlides;
    assert.equal(slides.length, 2);
    assert.equal(slides[0]._id, newer._id.toString());
    assert.equal(slides[1]._id, older._id.toString());
    assert.ok(!slides.some((s) => s._id === newestInactive._id.toString()));
  });

  test("popular mode aggregates eligible orders accurately, excludes cancelled/ineligible orders, and reports safe fallback when empty", async () => {
    const { token: adminToken } = await seedUser({ email: "admin-pop@test.com", mobile: "9333300004", isAdmin: true });
    const { user: buyer } = await seedUser({ email: "buyer-pop@test.com", mobile: "9333300005", isAdmin: false });

    const pLow = await seedProduct({ name: "Prayer Card Pack", category: "Photos", subcategory: "unframed photos", price: 100, mrp: 120, stock: 20 });
    const pTop = await seedProduct({ name: "Basilica Rosary", category: "Rosaries", subcategory: "thread rosary", price: 150, mrp: 200, stock: 20 });
    const pCancelledOnly = await seedProduct({ name: "Cancelled Statue", category: "Statues", subcategory: "pop statues", price: 900, mrp: 1000, stock: 5 });

    // No orders yet -> honest fallback metadata without fabricated sales
    const noSalesPreview = await api("POST", "/api/homepage/admin/preview", {
      token: adminToken,
      body: {
        heroMode: "popular",
        featuredProductId: null,
        heroLabel: "Popular Product",
        carouselEnabled: true,
        slideCount: 3,
        categories: defaultCatsPayload,
      },
    });
    assert.equal(noSalesPreview.status, 200);
    assert.equal(noSalesPreview.json.resolved.popularityMeta.hasReliableSalesData, false);
    assert.equal(noSalesPreview.json.resolved.popularityMeta.fallbackUsed, true);
    assert.ok(noSalesPreview.json.resolved.popularityMeta.message.toLowerCase().includes("no eligible"));

    // Seed eligible delivered order for pTop (qty 5) & pLow (qty 1), plus cancelled/unpaid/refunded orders for pCancelledOnly (qty 50)
    await Order.create({
      user: buyer._id,
      items: [
        { productId: pTop._id, name: pTop.name, price: 150, quantity: 5, image: pTop.image },
        { productId: pLow._id, name: pLow.name, price: 100, quantity: 1, image: pLow.image },
      ],
      totalAmount: 850,
      status: "Delivered",
    });
    await Order.create({
      user: buyer._id,
      items: [{ productId: pCancelledOnly._id, name: pCancelledOnly.name, price: 900, quantity: 50, image: pCancelledOnly.image }],
      totalAmount: 45000,
      status: "Cancelled",
    });
    await Order.create({
      user: buyer._id,
      items: [{ productId: pCancelledOnly._id, name: pCancelledOnly.name, price: 900, quantity: 20, image: pCancelledOnly.image }],
      totalAmount: 18000,
      status: "PendingPayment",
    });

    const savePop = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "popular",
        featuredProductId: null,
        heroLabel: "Popular Product",
        carouselEnabled: true,
        slideCount: 3,
        categories: defaultCatsPayload,
      },
    });
    assert.equal(savePop.status, 200);
    assert.equal(savePop.json.resolved.popularityMeta.hasReliableSalesData, true);
    assert.equal(savePop.json.resolved.popularityMeta.eligibleOrderCount, 1);
    assert.equal(savePop.json.resolved.heroSlides[0]._id, pTop._id.toString());
    assert.equal(savePop.json.resolved.heroSlides[1]._id, pLow._id.toString());
    assert.equal(savePop.json.resolved.heroSlides[0].salesBacked, true);
    assert.equal(savePop.json.resolved.heroSlides[2].salesBacked, false);
  });

  test("validates categories, reorders homepage visibility without deleting catalog categories, and rejects invalid modes/slide counts", async () => {
    const { token: adminToken } = await seedUser({ email: "admin-cat@test.com", mobile: "9333300006", isAdmin: true });
    await seedProduct({ name: "Brass Statue", category: "Statues", subcategory: "ceramic statues", price: 650, mrp: 800, stock: 4 });

    const invalidCat = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: null,
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: [{ category: "BogusCategory", visible: true, order: 0 }],
      },
    });
    assert.equal(invalidCat.status, 400);

    const invalidSlide = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: null,
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 25,
        categories: defaultCatsPayload,
      },
    });
    assert.equal(invalidSlide.status, 400);

    // Hide Statues from homepage & promote Lights to position 0
    const customOrder = [
      { category: "Lights", visible: true, order: 0 },
      { category: "Rosaries", visible: true, order: 1 },
      { category: "Cross", visible: true, order: 2 },
      { category: "Statues", visible: false, order: 3 },
      { category: "Photos", visible: true, order: 4 },
      { category: "Keychain", visible: true, order: 5 },
      { category: "Others", visible: true, order: 6 },
    ];
    const saveCat = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: null,
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: customOrder,
      },
    });
    assert.equal(saveCat.status, 200);
    const visibleNames = saveCat.json.resolved.categories.map((c) => c.category);
    assert.deepEqual(visibleNames, ["Lights", "Rosaries", "Cross", "Photos", "Keychain", "Others"]);

    // Existing category catalog and category product filtering remain intact
    const allCats = await api("GET", "/api/categories");
    assert.equal(allCats.status, 200);
    assert.ok(Array.isArray(allCats.json.Statues));

    const statueProducts = await api("GET", "/api/products?category=Statues");
    assert.equal(statueProducts.status, 200);
    assert.equal(statueProducts.json.length, 1);
  });

  test("manages New Arrivals in auto (createdAt desc) and manual modes, rejecting invalid or inactive product IDs", async () => {
    const { token: adminToken } = await seedUser({ email: "admin-na@test.com", mobile: "9333300007", isAdmin: true });

    const pOld = await seedProduct({ name: "Old Chain", category: "Chains", subcategory: "gold chain", price: 110, mrp: 150, stock: 5 });
    const pMid = await seedProduct({ name: "Mid Rosary", category: "Rosaries", subcategory: "wood rosary", price: 210, mrp: 250, stock: 5 });
    const pNew = await seedProduct({ name: "New Statue", category: "Statues", subcategory: "fibre statues", price: 950, mrp: 1100, stock: 5 });
    const pInactive = await seedProduct({ name: "Inactive Cross", category: "Cross", subcategory: "steel cross", price: 180, mrp: 220, stock: 5 });

    stores.products[0].createdAt = new Date("2026-08-01T10:00:00Z");
    stores.products[1].createdAt = new Date("2026-10-01T10:00:00Z");
    stores.products[2].createdAt = new Date("2026-12-01T10:00:00Z");
    stores.products[3].createdAt = new Date("2026-12-05T10:00:00Z");
    stores.products[3].isActive = false;

    // Default auto mode respects count & excludes inactive
    const autoPreview = await api("POST", "/api/homepage/admin/preview", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: null,
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: defaultCatsPayload,
        newArrivalsMode: "auto",
        newArrivalsCount: 2,
        newArrivalsProductIds: [],
      },
    });
    assert.equal(autoPreview.status, 200);
    assert.deepEqual(
      autoPreview.json.resolved.newArrivalsProducts.map((p) => p._id),
      [pNew._id.toString(), pMid._id.toString()]
    );

    // Reject manual mode with empty selection or inactive/bogus IDs
    const emptyManual = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: null,
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: defaultCatsPayload,
        newArrivalsMode: "manual",
        newArrivalsProductIds: [],
      },
    });
    assert.equal(emptyManual.status, 400);

    const inactiveManual = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: null,
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: defaultCatsPayload,
        newArrivalsMode: "manual",
        newArrivalsProductIds: [pOld._id.toString(), pInactive._id.toString()],
      },
    });
    assert.equal(inactiveManual.status, 400);

    const badIdManual = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: null,
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: defaultCatsPayload,
        newArrivalsMode: "manual",
        newArrivalsProductIds: ["bad-object-id"],
      },
    });
    assert.equal(badIdManual.status, 400);

    // Publish manual order [pOld, pNew] — must strictly show ONLY those two in exact order
    const saveManual = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: null,
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: defaultCatsPayload,
        newArrivalsMode: "manual",
        newArrivalsCount: 4,
        newArrivalsProductIds: [pOld._id.toString(), pNew._id.toString()],
      },
    });
    assert.equal(saveManual.status, 200);
    assert.deepEqual(
      saveManual.json.resolved.newArrivalsProducts.map((p) => p._id),
      [pOld._id.toString(), pNew._id.toString()]
    );

    const publicRes = await api("GET", "/api/homepage");
    assert.equal(publicRes.status, 200);
    assert.equal(publicRes.json.settings.newArrivalsMode, "manual");
    assert.deepEqual(
      publicRes.json.resolved.newArrivalsProducts.map((p) => p._id),
      [pOld._id.toString(), pNew._id.toString()]
    );
    assert.ok(!publicRes.json.resolved.newArrivalsProducts.some((p) => p._id === pMid._id.toString()));
  });

  test("manages Popular Products in auto (genuine non-cancelled/non-refunded sales) and manual modes + reset", async () => {
    const { token: adminToken } = await seedUser({ email: "admin-popsec@test.com", mobile: "9333300008", isAdmin: true });
    const { user: buyer } = await seedUser({ email: "buyer-popsec@test.com", mobile: "9333300009", isAdmin: false });

    const pBest = await seedProduct({ name: "Best Altar Cross", category: "Cross", subcategory: "steel cross", price: 320, mrp: 400, stock: 15 });
    const pSecond = await seedProduct({ name: "Second Rosary", category: "Rosaries", subcategory: "wood rosary", price: 180, mrp: 220, stock: 15 });
    const pRefunded = await seedProduct({ name: "Fully Refunded Statue", category: "Statues", subcategory: "fibre statues", price: 1500, mrp: 1800, stock: 15 });

    // Eligible delivered order vs cancelled / failed / fully-refunded orders
    await Order.create({
      user: buyer._id,
      items: [
        { productId: pBest._id, name: pBest.name, price: 320, quantity: 6, image: pBest.image },
        { productId: pSecond._id, name: pSecond.name, price: 180, quantity: 2, image: pSecond.image },
      ],
      totalAmount: 2280,
      status: "Delivered",
    });
    await Order.create({
      user: buyer._id,
      items: [{ productId: pRefunded._id, name: pRefunded.name, price: 1500, quantity: 10, image: pRefunded.image }],
      totalAmount: 15000,
      status: "Delivered",
      refundStatus: "processed",
      refundAmount: 15000,
    });
    await Order.create({
      user: buyer._id,
      items: [{ productId: pRefunded._id, name: pRefunded.name, price: 1500, quantity: 8, image: pRefunded.image }],
      totalAmount: 12000,
      status: "Cancelled",
    });

    // Public GET loads genuine sales order ranking for Popular Products even when Hero is featured!
    const publicAuto = await api("GET", "/api/homepage");
    assert.equal(publicAuto.status, 200);
    assert.equal(publicAuto.json.resolved.popularMode, "auto");
    assert.equal(publicAuto.json.resolved.popularSectionMeta.hasReliableSalesData, true);
    assert.equal(publicAuto.json.resolved.popularProducts[0]._id, pBest._id.toString());
    assert.equal(publicAuto.json.resolved.popularProducts[0].salesBacked, true);
    assert.equal(publicAuto.json.resolved.popularProducts[1]._id, pSecond._id.toString());
    assert.equal(publicAuto.json.resolved.popularProducts[2]._id, pRefunded._id.toString());
    assert.equal(publicAuto.json.resolved.popularProducts[2].salesBacked, false);

    // Switch Popular Products to manual order [pSecond] -> only pSecond shown
    const saveManualPop = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: null,
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 4,
        categories: defaultCatsPayload,
        popularMode: "manual",
        popularCount: 4,
        popularProductIds: [pSecond._id.toString()],
      },
    });
    assert.equal(saveManualPop.status, 200);
    assert.deepEqual(
      saveManualPop.json.resolved.popularProducts.map((p) => p._id),
      [pSecond._id.toString()]
    );

    // Preview does not overwrite saved manual mode, whereas reset restores both sections to auto
    const resetRes = await api("POST", "/api/homepage/admin/reset", { token: adminToken });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.settings.newArrivalsMode, "auto");
    assert.deepEqual(resetRes.json.settings.newArrivalsProductIds, []);
    assert.equal(resetRes.json.settings.popularMode, "auto");
    assert.deepEqual(resetRes.json.settings.popularProductIds, []);
    assert.equal(resetRes.json.resolved.popularProducts[0]._id, pBest._id.toString());
  });

  test("independently edits, reorders, deletes, previews, and saves multiple heroCards while preserving Popular Items and New Arrivals", async () => {
    const { token: adminToken } = await seedUser({ email: "admin-herocards@test.com", mobile: "9333300010", isAdmin: true });
    const { token: buyerToken } = await seedUser({ email: "buyer-herocards@test.com", mobile: "9333300011", isAdmin: false });

    const p1 = await seedProduct({
      name: "Silver Rosary",
      category: "Rosaries",
      subcategory: "silver rosary",
      price: 450,
      mrp: 550,
      stock: 10,
      image: "https://res.cloudinary.com/demo/image/upload/p1.jpg",
    });
    const p2 = await seedProduct({
      name: "Marble Statue",
      category: "Statues",
      subcategory: "marble statue",
      price: 1200,
      mrp: 1500,
      stock: 8,
      image: "https://res.cloudinary.com/demo/image/upload/p2.jpg",
    });
    const p3 = await seedProduct({
      name: "Wall Cross",
      category: "Cross",
      subcategory: "wood cross",
      price: 650,
      mrp: 800,
      stock: 12,
      image: "https://res.cloudinary.com/demo/image/upload/p3.jpg",
    });
    const pInactive = await seedProduct({
      name: "Hidden Relic",
      category: "Others",
      price: 300,
      stock: 5,
    });
    pInactive.isActive = false;

    const categoriesConfig = [
      { category: "Cross", visible: true, order: 0 },
      { category: "Rosaries", visible: true, order: 1 },
      { category: "Statues", visible: false, order: 2 },
      { category: "Photos", visible: true, order: 3 },
      { category: "Key Chains", visible: true, order: 4 },
      { category: "Others", visible: false, order: 5 },
    ];

    // Seed pre-existing Popular Items, New Arrivals, and Category settings that MUST NOT change
    const initialSetup = await api("PUT", "/api/homepage/admin", {
      token: adminToken,
      body: {
        heroMode: "featured",
        featuredProductId: p1._id.toString(),
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 3,
        heroCards: [
          {
            cardId: "hero-card-1",
            productId: p1._id.toString(),
            label: "Featured #1",
            title: "Original First Card",
            description: "First card description",
            image: "https://res.cloudinary.com/demo/image/upload/c1.jpg",
          },
          {
            cardId: "hero-card-2",
            productId: p2._id.toString(),
            label: "Featured #2",
            title: "Original Second Card",
            description: "Second card description",
            image: "https://res.cloudinary.com/demo/image/upload/c2.jpg",
          },
          {
            cardId: "hero-card-3",
            productId: p3._id.toString(),
            label: "Featured #3",
            title: "Original Third Card",
            description: "Third card description",
            image: "https://res.cloudinary.com/demo/image/upload/c3.jpg",
          },
        ],
        categories: categoriesConfig,
        newArrivalsMode: "manual",
        newArrivalsCount: 2,
        newArrivalsProductIds: [p3._id.toString(), p1._id.toString()],
        popularMode: "manual",
        popularCount: 2,
        popularProductIds: [p2._id.toString(), p1._id.toString()],
      },
    });
    assert.equal(initialSetup.status, 200);
    assert.equal(initialSetup.json.resolved.heroSlides.length, 3);

    // Security checks on hero-only endpoints
    const nonAdminPreview = await api("POST", "/api/homepage/admin/hero/preview", {
      token: buyerToken,
      body: { heroMode: "featured", heroLabel: "Hack", carouselEnabled: true, slideCount: 1, heroCards: [] },
    });
    assert.equal(nonAdminPreview.status, 403);

    const nonAdminSave = await api("PUT", "/api/homepage/admin/hero", {
      token: buyerToken,
      body: { heroMode: "featured", heroLabel: "Hack", carouselEnabled: true, slideCount: 1, heroCards: [] },
    });
    assert.equal(nonAdminSave.status, 403);

    const badImgHero = await api("PUT", "/api/homepage/admin/hero", {
      token: adminToken,
      body: {
        heroMode: "featured",
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 2,
        heroCards: [
          { cardId: "hero-card-1", productId: p1._id.toString(), image: "javascript:alert(1)" },
        ],
      },
    });
    assert.equal(badImgHero.status, 400);

    const inactiveProdHero = await api("PUT", "/api/homepage/admin/hero", {
      token: adminToken,
      body: {
        heroMode: "featured",
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 1,
        heroCards: [
          { cardId: "hero-card-1", productId: pInactive._id.toString() },
        ],
      },
    });
    assert.equal(inactiveProdHero.status, 400);

    // Preview edit on ONLY card #2 without altering saved DB or New Arrivals / Popular Items
    const previewSecondEdit = await api("POST", "/api/homepage/admin/hero/preview", {
      token: adminToken,
      body: {
        heroMode: "featured",
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 3,
        heroCards: [
          {
            cardId: "hero-card-1",
            productId: p1._id.toString(),
            label: "Featured #1",
            title: "Original First Card",
            description: "First card description",
            image: "https://res.cloudinary.com/demo/image/upload/c1.jpg",
          },
          {
            cardId: "hero-card-2",
            productId: p2._id.toString(),
            label: "Preview Badge #2",
            title: "Preview Edited Second Card",
            description: "Preview only desc 2",
            image: "https://res.cloudinary.com/demo/image/upload/c2-preview.jpg",
          },
          {
            cardId: "hero-card-3",
            productId: p3._id.toString(),
            label: "Featured #3",
            title: "Original Third Card",
            description: "Third card description",
            image: "https://res.cloudinary.com/demo/image/upload/c3.jpg",
          },
        ],
      },
    });
    assert.equal(previewSecondEdit.status, 200);
    assert.equal(previewSecondEdit.json.resolved.heroSlides[1].name, "Preview Edited Second Card");
    assert.equal(previewSecondEdit.json.settings.newArrivalsMode, "manual");
    assert.deepEqual(previewSecondEdit.json.settings.newArrivalsProductIds, [p3._id.toString(), p1._id.toString()]);
    assert.equal(previewSecondEdit.json.settings.popularMode, "manual");
    assert.deepEqual(previewSecondEdit.json.settings.popularProductIds, [p2._id.toString(), p1._id.toString()]);

    // Confirm public DB was NOT modified by preview
    const publicBeforeSave = await api("GET", "/api/homepage");
    assert.equal(publicBeforeSave.json.resolved.heroSlides[1].name, "Original Second Card");

    // Edit Card #2 and Card #3 independently, reorder [card-3, card-1, card-2], save via PUT /api/homepage/admin/hero
    const saveHeroRes = await api("PUT", "/api/homepage/admin/hero", {
      token: adminToken,
      body: {
        heroMode: "featured",
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 3,
        heroCards: [
          {
            cardId: "hero-card-3",
            productId: p3._id.toString(),
            label: "Special Cross",
            title: "Updated Third Card",
            description: "Hand-carved olive wood cross",
            image: "https://res.cloudinary.com/demo/image/upload/c3-updated.jpg",
          },
          {
            cardId: "hero-card-1",
            productId: p1._id.toString(),
            label: "Featured #1",
            title: "Original First Card",
            description: "First card description",
            image: "https://res.cloudinary.com/demo/image/upload/c1.jpg",
          },
          {
            cardId: "hero-card-2",
            productId: p2._id.toString(),
            label: "Altar Special",
            title: "Updated Second Card",
            description: "Pure white marble finish",
            image: "https://res.cloudinary.com/demo/image/upload/c2-updated.jpg",
          },
        ],
      },
    });
    assert.equal(saveHeroRes.status, 200);
    assert.deepEqual(
      saveHeroRes.json.resolved.heroSlides.map((s) => ({
        cardId: s.cardId,
        name: s.name,
        heroLabel: s.heroLabel,
        description: s.description,
        image: s.image,
      })),
      [
        {
          cardId: "hero-card-3",
          name: "Updated Third Card",
          heroLabel: "Special Cross",
          description: "Hand-carved olive wood cross",
          image: "https://res.cloudinary.com/demo/image/upload/c3-updated.jpg",
        },
        {
          cardId: "hero-card-1",
          name: "Original First Card",
          heroLabel: "Featured #1",
          description: "First card description",
          image: "https://res.cloudinary.com/demo/image/upload/c1.jpg",
        },
        {
          cardId: "hero-card-2",
          name: "Updated Second Card",
          heroLabel: "Altar Special",
          description: "Pure white marble finish",
          image: "https://res.cloudinary.com/demo/image/upload/c2-updated.jpg",
        },
      ]
    );

    // Delete middle card (hero-card-1) and save again
    const deleteHeroRes = await api("PUT", "/api/homepage/admin/hero", {
      token: adminToken,
      body: {
        heroMode: "featured",
        heroLabel: "Featured Product",
        carouselEnabled: true,
        slideCount: 2,
        heroCards: [
          {
            cardId: "hero-card-3",
            productId: p3._id.toString(),
            label: "Special Cross",
            title: "Updated Third Card",
            description: "Hand-carved olive wood cross",
            image: "https://res.cloudinary.com/demo/image/upload/c3-updated.jpg",
          },
          {
            cardId: "hero-card-2",
            productId: p2._id.toString(),
            label: "Altar Special",
            title: "Updated Second Card",
            description: "Pure white marble finish",
            image: "https://res.cloudinary.com/demo/image/upload/c2-updated.jpg",
          },
        ],
      },
    });
    assert.equal(deleteHeroRes.status, 200);

    // Simulate admin refresh + public homepage read: verify heroCards AND untouched New Arrivals / Popular Items / categories
    const adminAfter = await api("GET", "/api/homepage/admin", { token: adminToken });
    assert.equal(adminAfter.status, 200);
    assert.equal(adminAfter.json.settings.heroCards.length, 2);
    assert.equal(adminAfter.json.settings.heroCards[0].title, "Updated Third Card");
    assert.equal(adminAfter.json.settings.heroCards[1].title, "Updated Second Card");

    assert.equal(adminAfter.json.settings.newArrivalsMode, "manual");
    assert.equal(adminAfter.json.settings.newArrivalsCount, 2);
    assert.deepEqual(adminAfter.json.settings.newArrivalsProductIds, [p3._id.toString(), p1._id.toString()]);
    assert.equal(adminAfter.json.settings.popularMode, "manual");
    assert.equal(adminAfter.json.settings.popularCount, 2);
    assert.deepEqual(adminAfter.json.settings.popularProductIds, [p2._id.toString(), p1._id.toString()]);
    assert.deepEqual(
      adminAfter.json.settings.categories,
      initialSetup.json.settings.categories
    );

    const publicAfter = await api("GET", "/api/homepage");
    assert.equal(publicAfter.status, 200);
    assert.equal(publicAfter.json.resolved.heroSlides.length, 2);
    assert.equal(publicAfter.json.resolved.heroSlides[0].name, "Updated Third Card");
    assert.equal(publicAfter.json.resolved.heroSlides[0].heroLabel, "Special Cross");
    assert.equal(publicAfter.json.resolved.heroSlides[1].name, "Updated Second Card");
    assert.equal(publicAfter.json.resolved.heroSlides[1].heroLabel, "Altar Special");
    assert.deepEqual(
      publicAfter.json.resolved.newArrivalsProducts.map((p) => p._id),
      [p3._id.toString(), p1._id.toString()]
    );
    assert.deepEqual(
      publicAfter.json.resolved.popularProducts.map((p) => p._id),
      [p2._id.toString(), p1._id.toString()]
    );
  });
});
