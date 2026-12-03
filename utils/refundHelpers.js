const WebhookEvent = require("../models/WebhookEvent");
const sendEmail = require("./sendEmail");
const { getAdminEmails } = require("../config/adminEmails");
const {
  getRefundInitiatedEmail,
  getRefundProcessedEmail,
  getAdminRefundFailedAlert,
} = require("./emailTemplates");

const REFUND_STATUS_RANK = Object.freeze({
  none: 0,
  pending: 1,
  processing: 2,
  failed: 3,
  processed: 4,
});

const REFUND_INITIATED_SUBJECT = "Refund Initiated – Sri Gayathri Religious";
const REFUND_PROCESSED_SUBJECT = "Your Refund Has Been Processed – Sri Gayathri Religious";

const roundInr = (value) => Number(Number(value || 0).toFixed(2));

/**
 * Recomputes top-level Order refund fields from its refunds[] history while
 * keeping order.status (e.g. Cancelled) strictly separate from refundStatus.
 */
const computeOrderRefundSummary = (order) => {
  const list = Array.isArray(order.refunds) ? order.refunds : [];
  if (list.length === 0) {
    order.refundStatus = "none";
    order.refundId = undefined;
    order.refundAmount = 0;
    order.refundInitiatedAt = undefined;
    order.refundProcessedAt = undefined;
    order.refundFailedAt = undefined;
    order.refundFailureReason = undefined;
    order.refundNotificationNeedsAttention = false;
    return order;
  }

  const nonFailedTotal = roundInr(
    list
      .filter((r) => r.status === "pending" || r.status === "processing" || r.status === "processed")
      .reduce((sum, r) => sum + Number(r.amount || 0), 0)
  );
  const latestRefund = list[list.length - 1];
  const hasProcessing = list.some((r) => r.status === "processing");
  const hasPending = list.some((r) => r.status === "pending");
  const hasProcessed = list.some((r) => r.status === "processed");

  if (latestRefund.status === "failed") {
    order.refundStatus = "failed";
    order.refundNotificationNeedsAttention = true;
    order.refundFailureReason = latestRefund.failureReason || "Refund failed in Razorpay";
  } else if (hasProcessing) {
    order.refundStatus = "processing";
    order.refundNotificationNeedsAttention = false;
    order.refundFailureReason = undefined;
  } else if (hasPending) {
    order.refundStatus = "pending";
    order.refundNotificationNeedsAttention = false;
    order.refundFailureReason = undefined;
  } else if (hasProcessed) {
    order.refundStatus = "processed";
    order.refundNotificationNeedsAttention = false;
    order.refundFailureReason = undefined;
  } else {
    order.refundStatus = "none";
    order.refundNotificationNeedsAttention = false;
    order.refundFailureReason = undefined;
  }

  order.refundId = latestRefund.refundId;
  order.refundAmount = nonFailedTotal > 0 ? nonFailedTotal : roundInr(latestRefund.amount);

  const firstInitiated = list.find((r) => r.initiatedAt)?.initiatedAt;
  const latestProcessed = [...list].reverse().find((r) => r.processedAt)?.processedAt;
  const latestFailed = latestRefund.status === "failed" ? latestRefund.failedAt : undefined;

  if (firstInitiated) order.refundInitiatedAt = firstInitiated;
  if (latestProcessed) order.refundProcessedAt = latestProcessed;
  order.refundFailedAt = latestFailed;

  return order;
};

/**
 * Computes remaining refundable INR for an order based on non-failed refunds.
 */
const getRemainingRefundableInr = (order) => {
  const list = Array.isArray(order?.refunds) ? order.refunds : [];
  const committed = list
    .filter((r) => r.status === "pending" || r.status === "processing" || r.status === "processed")
    .reduce((sum, r) => sum + Number(r.amount || 0), 0);
  return Math.max(0, roundInr(Number(order?.totalAmount || 0) - committed));
};

/**
 * Applies a refund transition monotonically without ever downgrading a processed
 * (or already terminal failed) refund on out-of-order events.
 */
const upsertRefundRecord = (order, {
  refundId,
  paymentId,
  amountInr,
  currency = "INR",
  targetStatus,
  reason,
  failureReason,
  eventDate = new Date(),
}) => {
  if (!Array.isArray(order.refunds)) {
    order.refunds = [];
  }

  let record = order.refunds.find((r) => r.refundId === refundId);
  const incomingRank = REFUND_STATUS_RANK[targetStatus] ?? 0;

  if (!record) {
    record = {
      refundId,
      paymentId: paymentId || order.razorpayPaymentId,
      amount: roundInr(amountInr),
      currency: currency || "INR",
      status: targetStatus,
      reason: reason || undefined,
      failureReason: targetStatus === "failed" ? (failureReason || "Refund failed in Razorpay") : undefined,
      initiatedAt: eventDate,
      processedAt: targetStatus === "processed" ? eventDate : undefined,
      failedAt: targetStatus === "failed" ? eventDate : undefined,
    };
    order.refunds.push(record);
    computeOrderRefundSummary(order);
    return { record, downgradedOrSkipped: false };
  }

  const currentRank = REFUND_STATUS_RANK[record.status] ?? 0;
  if (incomingRank < currentRank) {
    // Out-of-order older event (e.g. refund.created after refund.processed or refund.failed).
    computeOrderRefundSummary(order);
    return { record, downgradedOrSkipped: true };
  }

  if (record.status === "processed" && targetStatus === "failed") {
    computeOrderRefundSummary(order);
    return { record, downgradedOrSkipped: true };
  }

  if (!record.paymentId && paymentId) record.paymentId = paymentId;
  if (Number(amountInr) > 0 && !record.amount) record.amount = roundInr(amountInr);
  if (reason && !record.reason) record.reason = reason;
  record.status = targetStatus;

  if (!record.initiatedAt) record.initiatedAt = eventDate;
  if (targetStatus === "processed") {
    record.processedAt = record.processedAt || eventDate;
    record.failureReason = undefined;
  } else if (targetStatus === "failed") {
    record.failedAt = record.failedAt || eventDate;
    record.failureReason = failureReason || record.failureReason || "Refund failed in Razorpay";
  }

  computeOrderRefundSummary(order);
  return { record, downgradedOrSkipped: false };
};

/**
 * Strips internal failure diagnostics and webhook/email audit metadata before
 * returning order documents to customer endpoints.
 */
const sanitizeOrderForCustomer = (orderDoc) => {
  const plain = typeof orderDoc?.toObject === "function" ? orderDoc.toObject() : { ...orderDoc };
  delete plain.refundFailureReason;
  delete plain.refundNotificationNeedsAttention;
  delete plain.refundInFlight;
  delete plain.refundLockAt;

  if (Array.isArray(plain.refunds)) {
    plain.refunds = plain.refunds.map((r) => ({
      refundId: r.refundId,
      amount: r.amount,
      currency: r.currency || "INR",
      status: r.status,
      initiatedAt: r.initiatedAt,
      processedAt: r.processedAt,
      failedAt: r.failedAt,
    }));
  }
  return plain;
};

/**
 * Records a processed webhook event key atomically to prevent duplicate handling.
 */
const claimWebhookEvent = async (eventId, meta = {}) => {
  try {
    await WebhookEvent.create({
      eventId,
      event: meta.event || "unknown",
      refundId: meta.refundId,
      paymentId: meta.paymentId,
      orderId: meta.orderId,
    });
    return { isDuplicate: false };
  } catch (err) {
    if (err && err.code === 11000) {
      return { isDuplicate: true };
    }
    throw err;
  }
};

/**
 * Dispatches idempotent customer / admin refund emails without blocking refund state persistence.
 */
const sendRefundNotifications = async ({ order, refundRecord, stage, customer }) => {
  if (!order || !refundRecord) return;
  const orderIdStr = order._id.toString();
  const isPartial = roundInr(refundRecord.amount) < roundInr(order.totalAmount);
  const customerName = customer?.username || order.customerName || "Customer";

  if (stage === "initiated") {
    if (refundRecord.status === "processed" || refundRecord.status === "failed") {
      return;
    }
    if (refundRecord.initiatedEmailSentAt) {
      return;
    }
    refundRecord.initiatedEmailSentAt = new Date();
    await order.save();

    if (!customer || !customer.email) {
      console.warn(`Refund initiated email skipped: missing customer email for order ${orderIdStr}`);
      return;
    }

    const html = getRefundInitiatedEmail({
      customerName,
      orderId: orderIdStr,
      refundId: refundRecord.refundId,
      refundAmount: refundRecord.amount,
      orderTotalAmount: order.totalAmount,
      initiatedAt: refundRecord.initiatedAt || new Date(),
      isPartial,
    });

    try {
      await sendEmail(customer.email, REFUND_INITIATED_SUBJECT, html);
    } catch (err) {
      console.error("Refund initiated email failed:", err.message);
    }
    return;
  }

  if (stage === "processed") {
    if (refundRecord.processedEmailSentAt) {
      return;
    }
    refundRecord.processedEmailSentAt = new Date();
    await order.save();

    if (!customer || !customer.email) {
      console.warn(`Refund processed email skipped: missing customer email for order ${orderIdStr}`);
      return;
    }

    const html = getRefundProcessedEmail({
      customerName,
      orderId: orderIdStr,
      refundId: refundRecord.refundId,
      refundAmount: refundRecord.amount,
      orderTotalAmount: order.totalAmount,
      processedAt: refundRecord.processedAt || new Date(),
      isPartial,
    });

    try {
      await sendEmail(customer.email, REFUND_PROCESSED_SUBJECT, html);
    } catch (err) {
      console.error("Refund processed email failed:", err.message);
    }
    return;
  }

  if (stage === "failed") {
    if (refundRecord.status === "processed" || refundRecord.failedAdminEmailSentAt) {
      return;
    }
    refundRecord.failedAdminEmailSentAt = new Date();
    await order.save();

    const adminHtml = getAdminRefundFailedAlert({
      orderId: orderIdStr,
      customerName,
      refundId: refundRecord.refundId,
      paymentId: refundRecord.paymentId || order.razorpayPaymentId,
      refundAmount: refundRecord.amount,
      orderTotalAmount: order.totalAmount,
      failedAt: refundRecord.failedAt || new Date(),
      failureReason: refundRecord.failureReason,
      isPartial,
    });

    for (const email of getAdminEmails()) {
      try {
        await sendEmail(
          email,
          `URGENT Refund Failed #${orderIdStr.slice(-6)} (${refundRecord.refundId})`,
          adminHtml
        );
      } catch (err) {
        console.error("Admin refund failure alert email failed:", err.message);
      }
    }
  }
};

module.exports = {
  REFUND_STATUS_RANK,
  REFUND_INITIATED_SUBJECT,
  REFUND_PROCESSED_SUBJECT,
  roundInr,
  computeOrderRefundSummary,
  getRemainingRefundableInr,
  upsertRefundRecord,
  sanitizeOrderForCustomer,
  claimWebhookEvent,
  sendRefundNotifications,
};
