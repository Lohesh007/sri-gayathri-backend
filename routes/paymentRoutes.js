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
  REFUND_LEASE_MS,
  roundInr,
  newLeaseToken,
  validateWebhookRefundAmount,
  computeOrderRefundSummary,
  getRemainingRefundableInr,
  updateOrderWithRetry,
  upsertRefundRecord,
  acquireWebhookEvent,
  markWebhookEventProcessed,
  markWebhookEventFailed,
  sendRefundNotifications,
  reconcileOrderRefundsFromGateway,
} = require("../utils/refundHelpers");

const { getAdminEmails } = require("../config/adminEmails");
const { calculateOrderPricing, toPaise } = require("../utils/shippingCalculator");
const {
  normalizeIndianPincode,
  isValidIndianPincode,
  extractIndianPincode,
  estimateDeliveryFromVelankanni,
} = require("../utils/deliveryEstimator");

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
    const {
      deliveryInstructions,
      pincode,
      state,
      district,
      expectedSubtotal,
      expectedShippingCharge,
      expectedTotalAmount,
    } = req.body || {};
    if (deliveryInstructions !== undefined && typeof deliveryInstructions !== "string") {
      return res.status(400).json({ message: "Invalid delivery instructions" });
    }
    if (state !== undefined && state !== null && typeof state !== "string") {
      return res.status(400).json({ message: "Invalid delivery state" });
    }
    if (district !== undefined && district !== null && typeof district !== "string") {
      return res.status(400).json({ message: "Invalid delivery district" });
    }
    const cleanInstructions = typeof deliveryInstructions === "string" ? deliveryInstructions.trim().slice(0, 500) : "";

    const rawPincode = pincode !== undefined && pincode !== null ? normalizeIndianPincode(pincode) : "";
    if (rawPincode && !isValidIndianPincode(rawPincode)) {
      return res.status(400).json({ message: "Please enter a valid 6-digit Indian PIN code" });
    }
    const resolvedPincode = rawPincode || extractIndianPincode(req.user.address);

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

    const { subtotal, shippingCharge, totalAmount } = calculateOrderPricing(verifiedItems);
    if (!Number.isFinite(totalAmount) || totalAmount <= 0 || subtotal <= 0) {
      return res.status(400).json({ message: "Invalid order total" });
    }

    // Reject if frontend expects a mismatched subtotal, shipping fee, or payable total
    if (
      (expectedSubtotal !== undefined && toPaise(expectedSubtotal) !== toPaise(subtotal)) ||
      (expectedShippingCharge !== undefined && toPaise(expectedShippingCharge) !== toPaise(shippingCharge)) ||
      (expectedTotalAmount !== undefined && toPaise(expectedTotalAmount) !== toPaise(totalAmount))
    ) {
      return res.status(400).json({
        message: "Order pricing or shipping charge has changed. Please review your updated cart before paying.",
        subtotal,
        shippingCharge,
        totalAmount,
      });
    }

    const estimateResult = await estimateDeliveryFromVelankanni({
      pincode: resolvedPincode,
      address: req.user.address,
      state: typeof state === "string" ? state : "",
      district: typeof district === "string" ? district : "",
    });
    const deliveryEstimate = {
      status: estimateResult.available ? "calculated" : "unavailable",
      label: estimateResult.label || undefined,
      zone: estimateResult.zone || undefined,
      zoneName: estimateResult.zoneName || undefined,
      band: estimateResult.band || undefined,
      district: estimateResult.district || undefined,
      state: estimateResult.state || undefined,
      minDays: typeof estimateResult.minDays === "number" ? estimateResult.minDays : undefined,
      maxDays: typeof estimateResult.maxDays === "number" ? estimateResult.maxDays : undefined,
      source: estimateResult.source || undefined,
      isApproximate: typeof estimateResult.isApproximate === "boolean" ? estimateResult.isApproximate : true,
      origin: estimateResult.origin,
      reason: estimateResult.reason || undefined,
      message: estimateResult.message,
      calculatedAt: new Date(),
    };

    const options = {
      amount: toPaise(totalAmount),
      currency: "INR",
      receipt: "receipt_" + Date.now(),
    };

    const razorpay = getRazorpayClient();
    const razorpayOrder = await razorpay.orders.create(options);

    // Save a PendingPayment Order snapshot in the database
    const pendingOrder = new Order({
      user: req.user._id,
      items: verifiedItems,
      subtotal,
      shippingCharge,
      totalAmount,
      customerName: req.user.username,
      mobile: req.user.mobile,
      address: req.user.address,
      pincode: resolvedPincode || undefined,
      deliveryInstructions: cleanInstructions,
      deliveryEstimate,
      status: "PendingPayment",
      razorpayOrderId: razorpayOrder.id,
    });
    await pendingOrder.save();

    res.json({
      orderId: razorpayOrder.id,
      amount: totalAmount,
      subtotal,
      shippingCharge,
      pincode: resolvedPincode || null,
      deliveryEstimate,
    });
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
          {
            $set: {
              status: "PaymentMismatch",
              razorpayPaymentId,
              capturedAmountPaise: paymentAmount,
              capturedCurrency: paymentCurrency,
            },
          },
          { returnDocument: "after" }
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
        {
          $set: {
            status: "ProcessingPayment",
            razorpayPaymentId,
            capturedAmountPaise: paymentAmount,
            capturedCurrency: paymentCurrency,
          },
        },
        { returnDocument: "after" }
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
        await Order.updateOne(
          { _id: claimedOrder._id, status: "ProcessingPayment" },
          { $set: { status: "Pending" } }
        );
        claimedOrder.status = "Pending";
      } catch (dbErr) {
        await handleWebhookFailure(`Database error during webhook fulfillment: ${dbErr.message}`);
        return res.status(200).send("fulfillment error recorded");
      }

      // Clear user's cart (non-fatal after payment + order confirmation)
      try {
        await Cart.updateOne({ user: claimedOrder.user }, { $set: { items: [] } });
      } catch (cartErr) {
        console.error("Webhook cart cleanup failed:", cartErr.message);
      }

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

        const orderBreakdown = {
          subtotal: claimedOrder.subtotal,
          shippingCharge: claimedOrder.shippingCharge,
          deliveryEstimate: claimedOrder.deliveryEstimate,
        };

        const adminEmailHtml = getAdminNewOrderAlert(
          claimedOrder._id.toString(),
          claimedOrder.customerName,
          claimedOrder.mobile,
          claimedOrder.address,
          productListTable,
          claimedOrder.totalAmount,
          claimedOrder.deliveryInstructions,
          true,
          orderBreakdown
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
            claimedOrder.deliveryInstructions,
            orderBreakdown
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

      const amountPaise = Number(refundEntity.amount);
      const currency = refundEntity.currency || "INR";
      if (
        currency !== "INR" ||
        (order.capturedCurrency && order.capturedCurrency !== "INR") ||
        !validateWebhookRefundAmount(order, refundId, amountPaise, targetStatus)
      ) {
        console.warn("Ignored refund webhook with invalid or excessive amount/currency for order", order._id.toString());
        return res.status(200).send("invalid refund payload ignored");
      }

      const rawEventHeaderId = typeof req.headers["x-razorpay-event-id"] === "string"
        ? req.headers["x-razorpay-event-id"].trim()
        : "";
      const acquiredLeases = [];

      const releaseLeasesAsFailed = async (errMsg) => {
        for (const lease of [...acquiredLeases].reverse()) {
          try {
            await markWebhookEventFailed({ eventId: lease.eventId, leaseToken: lease.leaseToken, errorMessage: errMsg });
          } catch (markErr) {
            console.error("Failed to mark webhook failure state:", markErr.message);
          }
        }
      };

      if (rawEventHeaderId) {
        const headerEventId = `evt:${rawEventHeaderId}`;
        const headerClaim = await acquireWebhookEvent({
          eventId: headerEventId,
          event,
          refundId,
          paymentId,
          orderId: order._id,
        });
        if (!headerClaim.acquired) {
          return res.status(200).send(headerClaim.reason === "already_processed" ? "already processed" : "already processing");
        }
        acquiredLeases.push({ eventId: headerEventId, leaseToken: headerClaim.leaseToken });
      }

      const stageEventId = `refund:${event}:${refundId}`;
      const stageClaim = await acquireWebhookEvent({
        eventId: stageEventId,
        event,
        refundId,
        paymentId,
        orderId: order._id,
      });
      if (!stageClaim.acquired) {
        if (stageClaim.reason === "already_processed") {
          for (const lease of acquiredLeases) {
            await markWebhookEventProcessed({ eventId: lease.eventId, leaseToken: lease.leaseToken, orderId: order._id });
          }
          return res.status(200).send("already processed");
        }
        await releaseLeasesAsFailed("Concurrent stage processing already active");
        return res.status(200).send("already processing");
      }
      acquiredLeases.push({ eventId: stageEventId, leaseToken: stageClaim.leaseToken });

      try {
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

        const rzpAttemptId = refundEntity.receipt || refundEntity.notes?.attemptId;
        const { order: updatedOrder, result: upsertResult } = await updateOrderWithRetry(order._id, (freshOrder) => {
          if (
            (freshOrder.capturedCurrency && freshOrder.capturedCurrency !== "INR") ||
            !validateWebhookRefundAmount(freshOrder, refundId, amountPaise, targetStatus)
          ) {
            return { abort: true, invalid: true };
          }
          if (
            freshOrder.activeRefundAttempt &&
            rzpAttemptId &&
            rzpAttemptId === freshOrder.activeRefundAttempt.attemptId
          ) {
            freshOrder.activeRefundAttempt = null;
          }

          return upsertRefundRecord(freshOrder, {
            refundId,
            attemptId: rzpAttemptId,
            paymentId,
            amountInr: roundInr(amountPaise / 100),
            currency,
            targetStatus,
            reason: refundEntity.notes?.reason,
            failureReason,
            eventDate,
          });
        });

        if (upsertResult?.invalid) {
          await releaseLeasesAsFailed("Webhook refund failed validation on fresh order state");
          return res.status(200).send("invalid refund payload ignored");
        }

        if (updatedOrder && upsertResult && !upsertResult.downgradedOrSkipped) {
          try {
            const customer = await User.findById(updatedOrder.user).select("username email");
            await sendRefundNotifications({
              order: updatedOrder,
              refundRecord: upsertResult.record,
              stage,
              customer,
            });
          } catch (notifyErr) {
            console.error("Refund webhook notification error (non-fatal after save):", notifyErr.message);
          }
        }

        for (const lease of acquiredLeases) {
          await markWebhookEventProcessed({ eventId: lease.eventId, leaseToken: lease.leaseToken, orderId: order._id });
        }
      } catch (whProcErr) {
        await releaseLeasesAsFailed(whProcErr.message);
        console.error("Refund webhook DB/processing failure:", whProcErr.message);
        return res.status(500).send("Webhook processing failed");
      }
    }

    res.status(200).send("ok");
  } catch (err) {
    console.error("Webhook processing error:", err);
    res.status(500).send("Webhook handler failed");
  }
});

// ADMIN INITIATE REFUND FOR A PAID ORDER (FULL OR PARTIAL)
router.post("/refund/:orderId", protect, isAdmin, async (req, res, next) => {
  try {
  const { orderId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(String(orderId))) {
    return res.status(400).json({ message: "Invalid order ID" });
  }

  const { amount, reason } = req.body || {};
  let requestedAmountInr = null;
  if (amount !== undefined && amount !== null && String(amount).trim() !== "") {
    if (typeof amount === "boolean") {
      return res.status(400).json({ message: "Refund amount must be a positive number" });
    }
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

  const now = new Date();
  const leaseToken = newLeaseToken();
  const attemptId = `refatt_${crypto.randomBytes(8).toString("hex")}`;

  // Pre-validate order before claiming attempt lock to return accurate 400/404/409 responses cleanly.
  const precheck = await Order.findById(orderId);
  if (!precheck) {
    return res.status(404).json({ message: "Order not found" });
  }
  if (precheck.status === "PendingPayment") {
    return res.status(400).json({ message: "Cannot refund an unpaid order" });
  }
  if (precheck.status === "ProcessingPayment") {
    return res.status(409).json({ message: "Payment fulfillment is currently in progress. Wait before initiating a refund." });
  }
  if (precheck.capturedCurrency && precheck.capturedCurrency !== "INR") {
    return res.status(400).json({ message: "Only INR payments are supported for automated refunds" });
  }
  if (!precheck.razorpayPaymentId) {
    return res.status(400).json({ message: "No Razorpay payment ID recorded for this order" });
  }
  if (precheck.activeRefundAttempt) {
    return res.status(409).json({
      code: "REFUND_RECONCILIATION_REQUIRED",
      message: "A refund attempt is already in progress or has an uncertain outcome. Run Reconcile Refund before retrying.",
      order: precheck,
    });
  }

  const remainingRefundable = getRemainingRefundableInr(precheck);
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

  // Atomically claim exclusive refund attempt lock (never silently overrides unresolved/crashed attempts).
  const lockedOrder = await Order.findOneAndUpdate(
    {
      _id: orderId,
      status: { $nin: ["PendingPayment", "ProcessingPayment"] },
      $or: [{ activeRefundAttempt: null }, { activeRefundAttempt: { $exists: false } }],
    },
    {
      $set: {
        activeRefundAttempt: {
          attemptId,
          amount: targetAmountInr,
          reason: cleanReason || undefined,
          status: "in_progress",
          leaseToken,
          startedAt: now,
          heartbeatAt: now,
          leaseExpiresAt: new Date(now.getTime() + REFUND_LEASE_MS),
        },
      },
    },
    { returnDocument: "after" }
  );

  if (!lockedOrder) {
    const latest = await Order.findById(orderId);
    return res.status(409).json({
      code: "REFUND_RECONCILIATION_REQUIRED",
      message: "A refund attempt is already in progress or requires reconciliation before retrying.",
      order: latest,
    });
  }

  // Re-check remaining refundable balance inside lock in case a webhook landed right before lock acquisition.
  const lockedRemaining = getRemainingRefundableInr(lockedOrder);
  if (targetAmountInr > lockedRemaining) {
    await Order.updateOne(
      { _id: orderId, "activeRefundAttempt.leaseToken": leaseToken },
      { $set: { activeRefundAttempt: null } }
    );
    return res.status(409).json({
      message: `Refund amount exceeds remaining refundable balance (₹${lockedRemaining})`,
    });
  }

  let heartbeatTimer = setInterval(() => {
    const beat = new Date();
    Order.updateOne(
      { _id: orderId, "activeRefundAttempt.leaseToken": leaseToken, "activeRefundAttempt.status": "in_progress" },
      {
        $set: {
          "activeRefundAttempt.heartbeatAt": beat,
          "activeRefundAttempt.leaseExpiresAt": new Date(beat.getTime() + REFUND_LEASE_MS),
        },
      }
    ).catch((hbErr) => console.error("Refund heartbeat update failed:", hbErr.message));
  }, 15000);
  if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

  let rzpRefund = null;
  try {
    const razorpay = getRazorpayClient();
    rzpRefund = await razorpay.payments.refund(lockedOrder.razorpayPaymentId, {
      amount: amountPaise,
      receipt: attemptId,
      notes: {
        orderId: lockedOrder._id.toString(),
        attemptId,
        reason: cleanReason || "Store refund",
      },
    });
  } catch (gatewayErr) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;

    const statusCode = Number(gatewayErr?.statusCode);
    const errMsg = gatewayErr?.error?.description || gatewayErr?.message || "Gateway error";

    // Definite pre-creation 4xx rejection from Razorpay: safe to release attempt lock cleanly.
    if (Number.isFinite(statusCode) && statusCode >= 400 && statusCode < 500) {
      await Order.updateOne(
        { _id: orderId, "activeRefundAttempt.leaseToken": leaseToken },
        { $set: { activeRefundAttempt: null } }
      );
      return res.status(400).json({ message: gatewayErr?.error?.description || "Unable to initiate Razorpay refund" });
    }

    // Network timeout, 5xx, or socket error: refund may have been created on Razorpay.
    // Preserve uncertain state and require reconciliation instead of blindly creating a second refund.
    console.error("Razorpay refund uncertain outcome:", errMsg);
    await Order.updateOne(
      { _id: orderId, "activeRefundAttempt.leaseToken": leaseToken },
      {
        $set: {
          "activeRefundAttempt.status": "uncertain",
          "activeRefundAttempt.errorMessage": "Refund outcome uncertain after gateway timeout/error; reconcile with Razorpay before retrying.",
          refundNotificationNeedsAttention: true,
        },
      }
    );
    const updated = await Order.findById(orderId);
    return res.status(504).json({
      code: "REFUND_OUTCOME_UNCERTAIN",
      needsReconciliation: true,
      attemptId,
      message: "Razorpay refund outcome is uncertain due to a timeout or gateway error. Reconcile before retrying.",
      order: updated,
    });
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }

  if (!rzpRefund || !rzpRefund.id) {
    await Order.updateOne(
      { _id: orderId, "activeRefundAttempt.leaseToken": leaseToken },
      {
        $set: {
          "activeRefundAttempt.status": "uncertain",
          "activeRefundAttempt.errorMessage": "Razorpay returned an incomplete refund response; reconcile with Razorpay.",
          refundNotificationNeedsAttention: true,
        },
      }
    );
    const updated = await Order.findById(orderId);
    return res.status(502).json({
      code: "REFUND_OUTCOME_UNCERTAIN",
      needsReconciliation: true,
      attemptId,
      message: "Razorpay did not return a complete refund reference. Reconcile before retrying.",
      order: updated,
    });
  }

  let savedOrder = null;
  let savedRecord = null;
  try {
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

    const updated = await updateOrderWithRetry(orderId, (freshOrder) => {
      const upsertRes = upsertRefundRecord(freshOrder, {
        refundId: rzpRefund.id,
        attemptId,
        paymentId: rzpRefund.payment_id || freshOrder.razorpayPaymentId,
        amountInr: actualAmountInr,
        currency: rzpRefund.currency || "INR",
        targetStatus: mappedStatus,
        reason: cleanReason || undefined,
        failureReason: rzpRefund.error_description || rzpRefund.error_code,
        eventDate,
      });

      if (freshOrder.activeRefundAttempt?.leaseToken === leaseToken) {
        freshOrder.activeRefundAttempt = null;
      }
      computeOrderRefundSummary(freshOrder);
      return upsertRes;
    });

    savedOrder = updated.order;
    savedRecord = updated.result?.record;
  } catch (saveErr) {
    // Razorpay succeeded (rzpRefund.id exists), but DB save failed: preserve uncertain attempt instead of deleting it!
    console.error("Failed persisting created Razorpay refund:", rzpRefund.id, saveErr.message);
    try {
      await Order.updateOne(
        { _id: orderId, "activeRefundAttempt.leaseToken": leaseToken },
        {
          $set: {
            "activeRefundAttempt.status": "uncertain",
            "activeRefundAttempt.errorMessage": `Razorpay refund ${rzpRefund.id} was created, but local save failed; run reconciliation.`,
            refundNotificationNeedsAttention: true,
          },
        }
      );
    } catch (markErr) {
      console.error("Failed marking uncertain refund save state:", markErr.message);
    }
    return res.status(500).json({
      code: "REFUND_OUTCOME_UNCERTAIN",
      needsReconciliation: true,
      attemptId,
      message: "Refund was created in Razorpay, but saving order state failed. Run Reconcile Refund to sync.",
    });
  }

  let notificationResult = { status: "skipped" };
  try {
    const stage =
      savedRecord?.status === "processed"
        ? "processed"
        : savedRecord?.status === "failed"
          ? "failed"
          : "initiated";
    if (savedOrder && savedRecord) {
      const customer = await User.findById(savedOrder.user).select("username email");
      notificationResult = await sendRefundNotifications({
        order: savedOrder,
        refundRecord: savedRecord,
        stage,
        customer,
      });
    }
  } catch (notifyErr) {
    console.error("Refund notification dispatch error after DB save:", notifyErr.message);
    notificationResult = { status: "failed", reason: notifyErr.message };
  }

  const refreshedOrder = (await Order.findById(orderId)) || savedOrder;
  const refreshedRefund =
    refreshedOrder?.refunds?.find((r) => r.refundId === rzpRefund.id) || savedRecord;

  return res.json({
    message: "Refund initiated successfully",
    notificationStatus: notificationResult.status,
    refund: refreshedRefund,
    order: refreshedOrder,
  });
  } catch (err) {
    return next(err);
  }
});

// ADMIN RECONCILE REFUND STATE WITH RAZORPAY (SAFE RECOVERY AFTER TIMEOUT OR CRASH)
router.post("/refund/:orderId/reconcile", protect, isAdmin, async (req, res, next) => {
  try {
  const { orderId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(String(orderId))) {
    return res.status(400).json({ message: "Invalid order ID" });
  }

  const order = await Order.findById(orderId);
  if (!order) return res.status(404).json({ message: "Order not found" });
  if (!order.razorpayPaymentId) {
    return res.status(400).json({ message: "No Razorpay payment ID recorded for this order" });
  }

  const attempt = order.activeRefundAttempt;
  if (
    attempt?.status === "in_progress" &&
    attempt.leaseExpiresAt &&
    new Date(attempt.leaseExpiresAt) > new Date()
  ) {
    return res.status(409).json({
      message: "Refund request is actively running; wait for completion before reconciling.",
      order,
    });
  }

  try {
    const customer = await User.findById(order.user).select("username email");
    const result = await reconcileOrderRefundsFromGateway({
      order,
      razorpay: getRazorpayClient(),
      customer,
    });

    return res.json({
      message: result.matchedAttempt
        ? `Recovered Razorpay refund ${result.matchedAttemptRefundId} cleanly.`
        : result.clearedStaleAttempt
          ? "Verified with Razorpay that no refund was created for the interrupted attempt; lock cleared."
          : "Refund records synchronized with Razorpay.",
      ...result,
    });
  } catch (err) {
    console.error("Refund reconciliation error:", err.message);
    return res.status(502).json({
      message: "Unable to reconcile refunds with Razorpay right now. Try again shortly.",
    });
  }
  } catch (err) {
    return next(err);
  }
});

// ADMIN RETRY FAILED / UNSENT REFUND EMAIL NOTIFICATIONS
router.post("/refund/:orderId/retry-notification", protect, isAdmin, async (req, res, next) => {
  try {
  const { orderId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(String(orderId))) {
    return res.status(400).json({ message: "Invalid order ID" });
  }

  const { refundId, stage } = req.body || {};
  const allowedStages = new Set(["initiated", "processed", "failed"]);
  if (stage !== undefined && (typeof stage !== "string" || !allowedStages.has(stage))) {
    return res.status(400).json({ message: "Invalid notification stage. Must be initiated, processed, or failed." });
  }

  const order = await Order.findById(orderId);
  if (!order) return res.status(404).json({ message: "Order not found" });
  if (!Array.isArray(order.refunds) || order.refunds.length === 0) {
    return res.status(400).json({ message: "No refunds recorded for this order" });
  }

  const targets = refundId
    ? order.refunds.filter((r) => r.refundId === refundId)
    : [order.refunds[order.refunds.length - 1]];

  if (targets.length === 0) {
    return res.status(404).json({ message: "Refund record not found on order" });
  }

  if (stage) {
    for (const record of targets) {
      if (stage === "processed" && record.status !== "processed") {
        return res.status(400).json({ message: "Cannot send processed notification for a non-processed refund" });
      }
      if (stage === "failed" && record.status !== "failed") {
        return res.status(400).json({ message: "Cannot send failed alert for a non-failed refund" });
      }
      if (stage === "initiated" && (record.status === "processed" || record.status === "failed")) {
        return res.status(409).json({ message: "Initiated notification is superseded by terminal refund status" });
      }
    }
  }

  const customer = await User.findById(order.user).select("username email");
  const results = [];

  for (const record of targets) {
    const targetStage =
      stage ||
      (record.status === "processed"
        ? "processed"
        : record.status === "failed"
          ? "failed"
          : "initiated");

    const outcome = await sendRefundNotifications({
      order,
      refundRecord: record,
      stage: targetStage,
      customer,
    });
    results.push({ refundId: record.refundId, stage: targetStage, ...outcome });
  }

  const refreshedOrder = (await Order.findById(orderId)) || order;

  return res.json({
    message: "Notification retry completed",
    results,
    order: refreshedOrder,
  });
  } catch (err) {
    return next(err);
  }
});

router.setRazorpayClient = (client) => {
  razorpayClientOverride = client;
};

module.exports = router;
