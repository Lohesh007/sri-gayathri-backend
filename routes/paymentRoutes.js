const express = require("express");
const router = express.Router();
const Razorpay = require("razorpay");
const crypto = require("crypto");
const escapeHtml = (value = "") => String(value).replace(/[&<>"']/g, (char) => {
  switch (char) {
    case "&": return "&amp;";
    case "<": return "&lt;";
    case ">": return "&gt;";
    case "\"": return "&quot;";
    case "'": return "&#39;";
    default: return char;
  }
});

const protect = require("../middleware/authMiddleware");
const Cart = require("../models/Cart");
const Order = require("../models/Order");
const Product = require("../models/Product");
const User = require("../models/User");
const sendEmail = require("../utils/sendEmail");
const { getCustomerOrderReceipt, getAdminNewOrderAlert, getAdminReconciliationAlert } = require("../utils/emailTemplates");

const ADMIN_EMAILS = [
  "loheshwaran311@gmail.com",
  "srigayathri444@gmail.com",
  "gayathrivijaya01@gmail.com"
];

let razorpayClientOverride = null;
const getRazorpayClient = () => {
  if (razorpayClientOverride) return razorpayClientOverride;
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw new Error("Razorpay credentials are not configured");
  }
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
};

const notifyReconciliation = async (order, issueType, paymentId, details) => {
  const html = getAdminReconciliationAlert(
    order._id.toString(),
    order.customerName,
    order.mobile,
    order.totalAmount,
    issueType,
    paymentId,
    details
  );
  for (const email of ADMIN_EMAILS) {
    try {
      await sendEmail(email, `URGENT Reconciliation Required #${order._id.toString().slice(-6)} (${issueType})`, html);
    } catch (err) {
      console.error("Reconciliation admin email failed:", err.message);
    }
  }
};

// CREATE ORDER
router.post("/create-order", protect, async (req, res) => {
  try {
    const { deliveryInstructions } = req.body || {};
    if (deliveryInstructions !== undefined && typeof deliveryInstructions !== "string") {
      return res.status(400).json({ message: "Invalid delivery instructions" });
    }
    const cleanInstructions = typeof deliveryInstructions === "string" ? deliveryInstructions.trim().slice(0, 500) : "";

    const cart = await Cart.findOne({ user: req.user._id });
    if (!cart || cart.items.length === 0) {
      return res.status(400).json({ message: "Cart is empty" });
    }

    const verifiedItems = [];
    for (const cartItem of cart.items) {
      const product = await Product.findById(cartItem.productId);
      if (!product) return res.status(400).json({ message: "A cart product is no longer available" });
      const quantity = Number(cartItem.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99 || quantity > product.stock) {
        return res.status(400).json({ message: "Cart quantity is invalid or exceeds stock for " + product.name });
      }
      verifiedItems.push({ productId: product._id, name: product.name, price: product.price, image: product.image, quantity });
    }
    const totalAmount = verifiedItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
    if (!Number.isFinite(totalAmount) || totalAmount <= 0) return res.status(400).json({ message: "Invalid order total" });

    const options = {
      amount: Math.round(totalAmount * 100),
      currency: "INR",
      receipt: "receipt_" + Date.now(),
    };

    const razorpay = getRazorpayClient();
    const razorpayOrder = await razorpay.orders.create(options);

    // Save a PendingPayment Order in the database
    const pendingOrder = new Order({
      user: req.user._id,
      items: verifiedItems,
      totalAmount,
      customerName: req.user.username,
      mobile: req.user.mobile,
      address: req.user.address,
      deliveryInstructions: cleanInstructions,
      status: "PendingPayment",
      razorpayOrderId: razorpayOrder.id,
    });
    await pendingOrder.save();

    res.json({ orderId: razorpayOrder.id, amount: totalAmount });
  } catch (error) {
    console.error("Razorpay order error:", error);
    res.status(500).json({ message: "Failed to create Razorpay order" });
  }
});

// VERIFY PAYMENT (DO NOT CREATE ORDER HERE)
router.post("/verify", protect, async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature
    } = req.body || {};

    if (
      typeof razorpay_order_id !== "string" || !razorpay_order_id ||
      typeof razorpay_payment_id !== "string" || !razorpay_payment_id ||
      typeof razorpay_signature !== "string" || !razorpay_signature
    ) {
      return res.status(400).json({ message: "Missing payment details" });
    }

    if (!process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ message: "Payment verification is not configured" });
    }

    const hmac = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET);
    hmac.update(razorpay_order_id + "|" + razorpay_payment_id);
    const generatedSignature = hmac.digest("hex");

    const supplied = Buffer.from(razorpay_signature, "utf8");
    const expected = Buffer.from(generatedSignature, "utf8");
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
      return res.status(400).json({ message: "Invalid payment signature" });
    }

    const order = await Order.findOne({ razorpayOrderId: razorpay_order_id, user: req.user._id });
    if (!order) return res.status(400).json({ message: "Pending payment order not found" });
    if (order.status === "PendingPayment") return res.json({ message: "Payment verified" });
    if (order.razorpayPaymentId === razorpay_payment_id && !["StockIssue", "PaymentMismatch"].includes(order.status)) {
      return res.json({ message: "Payment verified" });
    }
    return res.status(409).json({ message: "Order is already processed or requires support" });

  } catch (error) {
    console.error("Payment verify error:", error);
    res.status(500).json({ message: "Verification failed" });
  }
});

// RAZORPAY WEBHOOK (DIRECT SERVER-TO-SERVER CAPTURE)
router.post("/webhook", async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    // Webhook verification is mandatory and uses the exact raw request bytes.
    if (!webhookSecret || typeof signature !== "string" || !signature || !req.rawBody) {
      return res.status(401).json({ message: "Webhook verification is not configured" });
    }
    const digest = crypto.createHmac("sha256", webhookSecret).update(req.rawBody).digest("hex");
    const supplied = Buffer.from(signature, "utf8");
    const expected = Buffer.from(digest, "utf8");
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
      return res.status(400).json({ message: "Invalid webhook signature" });
    }

    const event = req.body?.event;

    if (event === "order.paid" || event === "payment.captured") {
      const paymentEntity = req.body?.payload?.payment?.entity;
      if (!paymentEntity) return res.status(200).send("ignored");

      const razorpayOrderId = paymentEntity.order_id;
      const razorpayPaymentId = paymentEntity.id;
      if (!razorpayOrderId || !razorpayPaymentId) return res.status(200).send("ignored");

      const paymentAmount = Number(paymentEntity.amount);
      const paymentCurrency = paymentEntity.currency;
      const order = await Order.findOne({ razorpayOrderId });
      if (!order) return res.status(200).send("order not found");
      if (order.status !== "PendingPayment") return res.status(200).send("already processed");

      const existingPaymentOrder = await Order.findOne({ razorpayPaymentId });
      if (existingPaymentOrder) return res.status(200).send("already processed");

      if (paymentAmount !== Math.round(order.totalAmount * 100) || paymentCurrency !== "INR") {
        console.error("Captured payment amount/currency mismatch for order", order._id.toString());
        const mismatchOrder = await Order.findOneAndUpdate(
          { _id: order._id, status: "PendingPayment" },
          { $set: { status: "PaymentMismatch", razorpayPaymentId } },
          { new: true }
        );
        if (mismatchOrder) {
          await notifyReconciliation(
            mismatchOrder,
            "PaymentMismatch",
            razorpayPaymentId,
            `Captured ${paymentAmount} ${paymentCurrency}, expected ${Math.round(order.totalAmount * 100)} INR`
          );
        }
        return res.status(200).send("payment mismatch recorded");
      }

      // Atomically claim fulfillment into ProcessingPayment before stock decrement.
      const claimedOrder = await Order.findOneAndUpdate(
        { _id: order._id, status: "PendingPayment" },
        { $set: { status: "ProcessingPayment", razorpayPaymentId } },
        { new: true }
      );
      if (!claimedOrder) return res.status(200).send("already processed");

      // Decrement stock safely. Roll back prior decrements on stock conflict or DB failure.
      const decremented = [];
      const handleWebhookFailure = async (reason) => {
        for (const prior of decremented) {
          try {
            await Product.updateOne({ _id: prior.productId }, { $inc: { stock: prior.quantity } });
          } catch (rbErr) {
            console.error("Webhook rollback stock error:", rbErr.message);
          }
        }
        try {
          await Order.updateOne({ _id: claimedOrder._id }, { $set: { status: "StockIssue" } });
        } catch (statusErr) {
          console.error("Webhook failed to mark StockIssue:", claimedOrder._id.toString(), statusErr.message);
        }
        console.error("Payment captured via webhook but fulfillment failed for order", claimedOrder._id.toString(), reason);
        await notifyReconciliation(claimedOrder, "StockIssue", razorpayPaymentId, reason);
      };

      try {
        for (const item of claimedOrder.items) {
          const validQty = Number.isInteger(item.quantity) && item.quantity >= 1;
          const stockResult = validQty
            ? await Product.updateOne(
                { _id: item.productId, stock: { $gte: item.quantity } },
                { $inc: { stock: -item.quantity } }
              )
            : { modifiedCount: 0 };
          if (stockResult.modifiedCount !== 1) {
            await handleWebhookFailure(`Insufficient stock during webhook fulfillment for ${item.name} (qty ${item.quantity})`);
            return res.status(200).send("stock conflict recorded");
          }
          decremented.push({ productId: item.productId, quantity: item.quantity });
        }
        await Order.updateOne({ _id: claimedOrder._id }, { $set: { status: "Pending" } });
        claimedOrder.status = "Pending";
      } catch (dbErr) {
        await handleWebhookFailure(`Database error during webhook fulfillment: ${dbErr.message}`);
        return res.status(200).send("fulfillment error recorded");
      }

      // Clear user's cart
      await Cart.updateOne({ user: claimedOrder.user }, { $set: { items: [] } });

      // Send confirmation emails (never fail webhook response after fulfillment)
      try {
        const user = await User.findById(claimedOrder.user);
        const productListTable = claimedOrder.items
          .map(
            (item) => `
            <tr style="border-bottom: 1px solid #f0e6ff;">
              <td style="padding: 10px 0; font-size: 15px; color: #333;">
                <b>${escapeHtml(item.name)}</b> <span style="color: #887799; font-size: 13px;">(x${item.quantity})</span>
              </td>
              <td style="padding: 10px 0; font-size: 15px; color: #333; text-align: right; font-weight: bold;">
                ₹${item.price * item.quantity}
              </td>
            </tr>
          `
          )
          .join("");

        const adminEmailHtml = getAdminNewOrderAlert(
          claimedOrder._id.toString(),
          claimedOrder.customerName,
          claimedOrder.mobile,
          claimedOrder.address,
          productListTable,
          claimedOrder.totalAmount,
          claimedOrder.deliveryInstructions,
          true
        );

        for (const email of ADMIN_EMAILS) {
          try {
            await sendEmail(email, `New Order Received #${claimedOrder._id.toString().slice(-6)} (Webhook)`, adminEmailHtml);
          } catch (err) {
            console.error("Webhook admin notification email failed:", err.message);
          }
        }

        if (user && user.email) {
          const customerEmailHtml = getCustomerOrderReceipt(
            claimedOrder.customerName,
            claimedOrder._id.toString(),
            claimedOrder.address,
            claimedOrder.mobile,
            productListTable,
            claimedOrder.totalAmount,
            claimedOrder.deliveryInstructions
          );
          try {
            await sendEmail(user.email, `Order Confirmation & Receipt #${claimedOrder._id.toString().slice(-6)}`, customerEmailHtml);
          } catch (emailErr) {
            console.error("Webhook customer confirmation email failed:", emailErr.message);
          }
        }
      } catch (emailBlockErr) {
        console.error("Webhook post-order notification error:", emailBlockErr.message);
      }
    }

    res.status(200).send("ok");
  } catch (err) {
    console.error("Webhook processing error:", err);
    res.status(500).send("Webhook handler failed");
  }
});

router.setRazorpayClient = (client) => {
  razorpayClientOverride = client;
};

module.exports = router;
