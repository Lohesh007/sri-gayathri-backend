const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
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
const isAdmin = require("../middleware/isAdmin");
const Cart = require("../models/Cart");
const Order = require("../models/Order");
const Product = require("../models/Product");
const User = require("../models/User");
const sendEmail = require("../utils/sendEmail");
const { getCustomerOrderReceipt, getAdminNewOrderAlert, getAdminReconciliationAlert } = require("../utils/emailTemplates");
const {
  roundInr,
  getRemainingRefundableInr,
  upsertRefundRecord,
  claimWebhookEvent,
  sendRefundNotifications,
} = require("../utils/refundHelpers");

const { getAdminEmails } = require("../config/adminEmails");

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
  for (const email of getAdminEmails()) {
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

        for (const email of getAdminEmails()) {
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
    } else if (event === "refund.created" || event === "refund.processed" || event === "refund.failed") {
      const refundEntity = req.body?.payload?.refund?.entity;
      const paymentEntity = req.body?.payload?.payment?.entity;
      const refundId = refundEntity?.id;
      const paymentId = refundEntity?.payment_id || paymentEntity?.id;
      if (!refundEntity || !refundId || !paymentId) {
        return res.status(200).send("ignored");
      }

      const order = await Order.findOne({ razorpayPaymentId: paymentId });
      if (!order) {
        return res.status(200).send("order not found");
      }

      if (paymentEntity?.order_id && order.razorpayOrderId && paymentEntity.order_id !== order.razorpayOrderId) {
        console.warn("Ignored refund webhook due to order_id mismatch for order", order._id.toString());
        return res.status(200).send("refund payment order mismatch ignored");
      }

      if (refundEntity.notes?.orderId && String(refundEntity.notes.orderId) !== String(order._id)) {
        console.warn("Ignored refund webhook due to notes.orderId mismatch for order", order._id.toString());
        return res.status(200).send("refund order mismatch ignored");
      }

      const amountPaise = Number(refundEntity.amount);
      const currency = refundEntity.currency || "INR";
      if (!Number.isFinite(amountPaise) || amountPaise <= 0 || currency !== "INR" || amountPaise > Math.round(order.totalAmount * 100)) {
        console.warn("Ignored refund webhook with invalid amount or currency for order", order._id.toString());
        return res.status(200).send("invalid refund payload ignored");
      }

      const rawEventHeaderId = typeof req.headers["x-razorpay-event-id"] === "string"
        ? req.headers["x-razorpay-event-id"].trim()
        : "";
      if (rawEventHeaderId) {
        const headerDup = await claimWebhookEvent(`evt:${rawEventHeaderId}`, {
          event,
          refundId,
          paymentId,
          orderId: order._id,
        });
        if (headerDup.isDuplicate) {
          return res.status(200).send("already processed");
        }
      }

      const stageDup = await claimWebhookEvent(`refund:${event}:${refundId}`, {
        event,
        refundId,
        paymentId,
        orderId: order._id,
      });
      if (stageDup.isDuplicate) {
        return res.status(200).send("already processed");
      }

      const targetStatus =
        event === "refund.processed"
          ? "processed"
          : event === "refund.failed"
            ? "failed"
            : "processing";
      const stage =
        event === "refund.processed"
          ? "processed"
          : event === "refund.failed"
            ? "failed"
            : "initiated";

      const eventTimestamp = refundEntity.created_at || req.body?.created_at;
      const eventDate = Number.isFinite(Number(eventTimestamp)) && Number(eventTimestamp) > 0
        ? new Date(Number(eventTimestamp) * 1000)
        : new Date();

      const failureReason =
        targetStatus === "failed"
          ? [refundEntity.error_code, refundEntity.error_description || refundEntity.status_details?.error_reason]
              .filter(Boolean)
              .join(": ") || "Razorpay reported refund failure"
          : undefined;

      const { record, downgradedOrSkipped } = upsertRefundRecord(order, {
        refundId,
        paymentId,
        amountInr: roundInr(amountPaise / 100),
        currency,
        targetStatus,
        failureReason,
        eventDate,
      });
      await order.save();

      if (!downgradedOrSkipped) {
        const customer = await User.findById(order.user).select("username email");
        await sendRefundNotifications({ order, refundRecord: record, stage, customer });
      }
    }

    res.status(200).send("ok");
  } catch (err) {
    console.error("Webhook processing error:", err);
    res.status(500).send("Webhook handler failed");
  }
});

// ADMIN INITIATE REFUND FOR A PAID ORDER (FULL OR PARTIAL)
router.post("/refund/:orderId", protect, isAdmin, async (req, res) => {
  const { orderId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(String(orderId))) {
    return res.status(400).json({ message: "Invalid order ID" });
  }

  const { amount, reason } = req.body || {};
  let requestedAmountInr = null;
  if (amount !== undefined && amount !== null && String(amount).trim() !== "") {
    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ message: "Refund amount must be a positive number" });
    }
    requestedAmountInr = roundInr(parsedAmount);
  }

  if (reason !== undefined && typeof reason !== "string") {
    return res.status(400).json({ message: "Invalid refund reason" });
  }
  const cleanReason = typeof reason === "string" ? reason.trim().slice(0, 250) : "";

  const staleLockCutoff = new Date(Date.now() - 60000);
  const lockedOrder = await Order.findOneAndUpdate(
    {
      _id: orderId,
      $or: [{ refundInFlight: { $ne: true } }, { refundLockAt: { $lt: staleLockCutoff } }],
    },
    { $set: { refundInFlight: true, refundLockAt: new Date() } },
    { new: true }
  );

  if (!lockedOrder) {
    const existing = await Order.findById(orderId);
    if (!existing) return res.status(404).json({ message: "Order not found" });
    return res.status(409).json({ message: "A refund request is already in progress for this order" });
  }

  try {
    if (lockedOrder.status === "PendingPayment") {
      return res.status(400).json({ message: "Cannot refund an unpaid order" });
    }
    if (!lockedOrder.razorpayPaymentId) {
      return res.status(400).json({ message: "No Razorpay payment ID recorded for this order" });
    }

    const remainingRefundable = getRemainingRefundableInr(lockedOrder);
    if (remainingRefundable <= 0) {
      return res.status(409).json({ message: "Order has already been fully refunded or has a full refund in progress" });
    }

    const targetAmountInr = requestedAmountInr !== null ? requestedAmountInr : remainingRefundable;
    if (targetAmountInr > remainingRefundable) {
      return res.status(400).json({
        message: `Refund amount exceeds remaining refundable balance (₹${remainingRefundable})`,
      });
    }

    const amountPaise = Math.round(targetAmountInr * 100);
    if (amountPaise < 100) {
      return res.status(400).json({ message: "Minimum refund amount is ₹1" });
    }

    const razorpay = getRazorpayClient();
    const rzpRefund = await razorpay.payments.refund(lockedOrder.razorpayPaymentId, {
      amount: amountPaise,
      notes: {
        orderId: lockedOrder._id.toString(),
        reason: cleanReason || "Store refund",
      },
    });

    if (!rzpRefund || !rzpRefund.id) {
      return res.status(502).json({ message: "Razorpay did not return a valid refund reference" });
    }

    const rawGatewayStatus = String(rzpRefund.status || "pending").toLowerCase();
    const mappedStatus =
      rawGatewayStatus === "processed"
        ? "processed"
        : rawGatewayStatus === "failed"
          ? "failed"
          : "processing";

    const actualAmountInr = rzpRefund.amount ? roundInr(Number(rzpRefund.amount) / 100) : targetAmountInr;
    const eventDate = Number.isFinite(Number(rzpRefund.created_at)) && Number(rzpRefund.created_at) > 0
      ? new Date(Number(rzpRefund.created_at) * 1000)
      : new Date();

    const { record } = upsertRefundRecord(lockedOrder, {
      refundId: rzpRefund.id,
      paymentId: rzpRefund.payment_id || lockedOrder.razorpayPaymentId,
      amountInr: actualAmountInr,
      currency: rzpRefund.currency || "INR",
      targetStatus: mappedStatus,
      reason: cleanReason || undefined,
      failureReason: rzpRefund.error_description || rzpRefund.error_code,
      eventDate,
    });

    lockedOrder.refundInFlight = false;
    await lockedOrder.save();

    const stage = mappedStatus === "processed" ? "processed" : mappedStatus === "failed" ? "failed" : "initiated";
    const customer = await User.findById(lockedOrder.user).select("username email");
    await sendRefundNotifications({ order: lockedOrder, refundRecord: record, stage, customer });

    return res.json({
      message: "Refund initiated successfully",
      refund: record,
      order: lockedOrder,
    });
  } catch (err) {
    console.error("Admin refund initiation error:", err.message || "Refund failed");
    return res.status(502).json({
      message: err?.error?.description || "Unable to initiate Razorpay refund",
    });
  } finally {
    try {
      await Order.updateOne({ _id: orderId }, { $set: { refundInFlight: false } });
    } catch (unlockErr) {
      console.error("Failed to release refund lock:", unlockErr.message);
    }
  }
});

router.setRazorpayClient = (client) => {
  razorpayClientOverride = client;
};

module.exports = router;
