const crypto = require("crypto");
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
const getRefundInitiatedSubject = (orderId) =>
  `Refund Initiated – Order #${String(orderId || "").slice(-6)}`;
const REFUND_PROCESSED_SUBJECT = "Your Refund Has Been Processed – Sri Gayathri Religious";
const REFUND_LEASE_MS = 120000;
const WEBHOOK_LEASE_MS = 120000;

const roundInr = (value) => Number(Number(value || 0).toFixed(2));
const toPaise = (inrAmount) => Math.round(Number(inrAmount || 0) * 100);
const newLeaseToken = () =>
  typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString("hex");

const ensureNotificationShape = (record) => {
  if (!record.notifications) {
    record.notifications = {};
  }
  for (const key of ["initiated", "processed", "failedAdmin"]) {
    if (!record.notifications[key]) {
      record.notifications[key] = {
        status: "not_sent",
        attempts: 0,
        deliveredRecipients: [],
      };
    } else if (key === "failedAdmin" && !Array.isArray(record.notifications[key].deliveredRecipients)) {
      record.notifications[key].deliveredRecipients = [];
    }
  }
  return record.notifications;
};

/**
 * Returns total paise committed by non-failed refunds (pending, processing, processed).
 * Failed refunds never count toward refunded amounts.
 */
const getCommittedRefundPaise = (order) => {
  const list = Array.isArray(order?.refunds) ? order.refunds : [];
  return list
    .filter((r) => r.status === "pending" || r.status === "processing" || r.status === "processed")
    .reduce((sum, r) => sum + toPaise(r.amount), 0);
};

/**
 * Validates whether an incoming webhook refund amount stays within the captured payment amount.
 */
const validateWebhookRefundAmount = (order, refundId, amountPaise, targetStatus) => {
  const maxOrderPaise = toPaise(order?.totalAmount);
  if (!Number.isFinite(amountPaise) || amountPaise <= 0 || amountPaise > maxOrderPaise) {
    return false;
  }
  if (targetStatus === "failed") {
    return true;
  }

  const list = Array.isArray(order?.refunds) ? order.refunds : [];
  const existing = list.find((r) => r.refundId === refundId);
  const otherCommittedPaise = list
    .filter((r) => r.refundId !== refundId && ["pending", "processing", "processed"].includes(r.status))
    .reduce((sum, r) => sum + toPaise(r.amount), 0);

  if (existing && ["pending", "processing", "processed"].includes(existing.status)) {
    return otherCommittedPaise + toPaise(existing.amount) <= maxOrderPaise;
  }
  return otherCommittedPaise + amountPaise <= maxOrderPaise;
};

/**
 * Recomputes top-level Order refund fields from its refunds[] history while
 * keeping order.status (e.g. Cancelled) strictly separate from refundStatus.
 * Failed refunds do not count toward order.refundAmount.
 */
const computeOrderRefundSummary = (order) => {
  const list = Array.isArray(order.refunds) ? order.refunds : [];
  const hasUncertainAttempt = order.activeRefundAttempt?.status === "uncertain";

  if (list.length === 0) {
    order.refundStatus = "none";
    order.refundId = undefined;
    order.refundAmount = 0;
    order.refundInitiatedAt = undefined;
    order.refundProcessedAt = undefined;
    order.refundFailedAt = undefined;
    order.refundFailureReason = hasUncertainAttempt ? order.activeRefundAttempt.errorMessage : undefined;
    order.refundNotificationNeedsAttention = Boolean(hasUncertainAttempt);
    return order;
  }

  const nonFailedTotalInr = roundInr(getCommittedRefundPaise(order) / 100);
  const latestRefund = list[list.length - 1];
  const hasProcessing = list.some((r) => r.status === "processing");
  const hasPending = list.some((r) => r.status === "pending");
  const hasProcessed = list.some((r) => r.status === "processed");

  if (hasProcessing) {
    order.refundStatus = "processing";
    order.refundNotificationNeedsAttention = Boolean(hasUncertainAttempt);
    order.refundFailureReason = hasUncertainAttempt ? order.activeRefundAttempt.errorMessage : undefined;
  } else if (hasPending) {
    order.refundStatus = "pending";
    order.refundNotificationNeedsAttention = Boolean(hasUncertainAttempt);
    order.refundFailureReason = hasUncertainAttempt ? order.activeRefundAttempt.errorMessage : undefined;
  } else if (latestRefund.status === "failed") {
    order.refundStatus = "failed";
    order.refundNotificationNeedsAttention = true;
    order.refundFailureReason = latestRefund.failureReason || "Refund failed in Razorpay";
  } else if (hasProcessed) {
    order.refundStatus = "processed";
    order.refundNotificationNeedsAttention = Boolean(hasUncertainAttempt);
    order.refundFailureReason = hasUncertainAttempt ? order.activeRefundAttempt.errorMessage : undefined;
  } else {
    order.refundStatus = "none";
    order.refundNotificationNeedsAttention = Boolean(hasUncertainAttempt);
    order.refundFailureReason = hasUncertainAttempt ? order.activeRefundAttempt.errorMessage : undefined;
  }

  order.refundId = latestRefund.refundId;
  order.refundAmount = nonFailedTotalInr;

  const firstInitiated = list.find((r) => r.initiatedAt)?.initiatedAt;
  const latestProcessed = [...list].reverse().find((r) => r.processedAt)?.processedAt;
  const latestFailed = latestRefund.status === "failed" ? latestRefund.failedAt : undefined;

  if (firstInitiated) order.refundInitiatedAt = firstInitiated;
  if (latestProcessed) order.refundProcessedAt = latestProcessed;
  order.refundFailedAt = latestFailed;

  return order;
};

/**
 * Computes remaining refundable INR for an order based on non-failed refunds
 * (and optionally excluding/including an active uncertain attempt).
 */
const getRemainingRefundableInr = (order, { includePendingAttempt = false } = {}) => {
  const maxOrderPaise = toPaise(order?.totalAmount);
  let committedPaise = getCommittedRefundPaise(order);
  if (includePendingAttempt && order?.activeRefundAttempt?.amount) {
    committedPaise += toPaise(order.activeRefundAttempt.amount);
  }
  return Math.max(0, roundInr((maxOrderPaise - committedPaise) / 100));
};

/**
 * Applies a refund transition monotonically without ever downgrading a processed
 * (or already terminal failed) refund on out-of-order events.
 */
const upsertRefundRecord = (order, {
  refundId,
  attemptId,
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
      attemptId: attemptId || undefined,
      paymentId: paymentId || order.razorpayPaymentId,
      amount: roundInr(amountInr),
      currency: currency || "INR",
      status: targetStatus,
      reason: reason || undefined,
      failureReason: targetStatus === "failed" ? (failureReason || "Refund failed in Razorpay") : undefined,
      initiatedAt: eventDate,
      processedAt: targetStatus === "processed" ? eventDate : undefined,
      failedAt: targetStatus === "failed" ? eventDate : undefined,
      notifications: {
        initiated: { status: "not_sent", attempts: 0 },
        processed: { status: "not_sent", attempts: 0 },
        failedAdmin: { status: "not_sent", attempts: 0, deliveredRecipients: [] },
      },
    };
    order.refunds.push(record);
    computeOrderRefundSummary(order);
    return { record, downgradedOrSkipped: false };
  }

  ensureNotificationShape(record);
  const currentRank = REFUND_STATUS_RANK[record.status] ?? 0;
  if (incomingRank < currentRank) {
    computeOrderRefundSummary(order);
    return { record, downgradedOrSkipped: true };
  }

  if (record.status === "processed" && targetStatus === "failed") {
    computeOrderRefundSummary(order);
    return { record, downgradedOrSkipped: true };
  }

  if (!record.attemptId && attemptId) record.attemptId = attemptId;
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
 * Strips internal failure diagnostics and attempt/email audit metadata before
 * returning order documents to customer endpoints.
 */
const sanitizeOrderForCustomer = (orderDoc) => {
  const plain = typeof orderDoc?.toObject === "function" ? orderDoc.toObject() : { ...orderDoc };
  delete plain.refundFailureReason;
  delete plain.refundNotificationNeedsAttention;
  delete plain.activeRefundAttempt;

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
 * Acquires an exclusive processing lease for a webhook event key, allowing safe
 * retries after failures while blocking concurrent duplicate execution and
 * already-processed events.
 */
const acquireWebhookEvent = async ({ eventId, event, refundId, paymentId, orderId, leaseMs = WEBHOOK_LEASE_MS }) => {
  const now = new Date();
  const leaseToken = newLeaseToken();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  try {
    await WebhookEvent.create({
      eventId,
      event: event || "unknown",
      refundId,
      paymentId,
      orderId,
      status: "processing",
      attempts: 1,
      leaseToken,
      leaseExpiresAt,
      receivedAt: now,
    });
    return { acquired: true, leaseToken };
  } catch (err) {
    if (!err || err.code !== 11000) throw err;
  }

  const claimed = await WebhookEvent.findOneAndUpdate(
    {
      eventId,
      $or: [
        { status: { $in: ["received", "failed"] } },
        { status: "processing", leaseExpiresAt: { $lt: now } },
      ],
    },
    {
      $set: {
        status: "processing",
        leaseToken,
        leaseExpiresAt,
        lastError: undefined,
      },
      $inc: { attempts: 1 },
    },
    { new: true }
  );

  if (claimed) {
    return { acquired: true, leaseToken };
  }

  const existing = await WebhookEvent.findOne({ eventId });
  if (existing?.status === "processed") {
    return { acquired: false, reason: "already_processed" };
  }
  return { acquired: false, reason: "already_processing" };
};

const markWebhookEventProcessed = async ({ eventId, leaseToken, orderId }) => {
  await WebhookEvent.updateOne(
    { eventId, leaseToken },
    {
      $set: {
        status: "processed",
        processedAt: new Date(),
        leaseExpiresAt: null,
        lastError: undefined,
        ...(orderId ? { orderId } : {}),
      },
    }
  );
};

const markWebhookEventFailed = async ({ eventId, leaseToken, errorMessage }) => {
  await WebhookEvent.updateOne(
    { eventId, leaseToken },
    {
      $set: {
        status: "failed",
        leaseExpiresAt: null,
        lastError: String(errorMessage || "Webhook processing failed").slice(0, 300),
      },
    }
  );
};

/**
 * Dispatches refund notifications while recording delivery status only AFTER
 * the email provider confirms success, keeping failed deliveries retryable.
 */
const sendRefundNotifications = async ({ order, refundRecord, stage, customer }) => {
  if (!order || !refundRecord) return { status: "skipped" };

  const notifications = ensureNotificationShape(refundRecord);
  const orderIdStr = order._id.toString();
  const isPartial = toPaise(refundRecord.amount) < toPaise(order.totalAmount);
  const customerName = customer?.username || order.customerName || "Customer";

  if (stage === "initiated" || stage === "processed") {
    const notifKey = stage === "initiated" ? "initiated" : "processed";
    const legacyField = stage === "initiated" ? "initiatedEmailSentAt" : "processedEmailSentAt";
    const notif = notifications[notifKey];

    if (notif.status === "sent") {
      return { status: "already_sent" };
    }
    if (stage === "initiated" && (refundRecord.status === "processed" || refundRecord.status === "failed" || notifications.processed.status === "sent")) {
      return { status: "superseded" };
    }
    if (notif.status === "sending" && notif.lastAttemptAt && Date.now() - new Date(notif.lastAttemptAt).getTime() < 60000) {
      return { status: "in_flight" };
    }

    if (!customer || !customer.email) {
      notif.status = "failed";
      notif.attempts = (notif.attempts || 0) + 1;
      notif.lastAttemptAt = new Date();
      notif.lastError = "Missing customer email";
      await order.save();
      console.warn(`Refund ${stage} email skipped: missing customer email for order ${orderIdStr}`);
      return { status: "failed", reason: "missing_email" };
    }

    notif.status = "sending";
    notif.attempts = (notif.attempts || 0) + 1;
    notif.lastAttemptAt = new Date();
    notif.lastError = undefined;
    await order.save();

    const subject =
      stage === "initiated" ? getRefundInitiatedSubject(orderIdStr) : REFUND_PROCESSED_SUBJECT;
    const html =
      stage === "initiated"
        ? getRefundInitiatedEmail({
            customerName,
            orderId: orderIdStr,
            refundId: refundRecord.refundId,
            refundAmount: refundRecord.amount,
            orderTotalAmount: order.totalAmount,
            initiatedAt: refundRecord.initiatedAt || new Date(),
            isPartial,
          })
        : getRefundProcessedEmail({
            customerName,
            orderId: orderIdStr,
            refundId: refundRecord.refundId,
            refundAmount: refundRecord.amount,
            orderTotalAmount: order.totalAmount,
            processedAt: refundRecord.processedAt || new Date(),
            isPartial,
          });

    try {
      await sendEmail(customer.email, subject, html);
      const sentTime = new Date();
      notif.status = "sent";
      notif.sentAt = sentTime;
      notif.lastError = undefined;
      refundRecord[legacyField] = sentTime;
      await order.save();
      return { status: "sent" };
    } catch (err) {
      notif.status = "failed";
      notif.lastError = String(err?.message || "Email delivery failed").slice(0, 250);
      await order.save();
      console.error(`Refund ${stage} email failed:`, notif.lastError);
      return { status: "failed", reason: notif.lastError };
    }
  }

  if (stage === "failed") {
    const notif = notifications.failedAdmin;
    if (refundRecord.status === "processed") {
      return { status: "superseded" };
    }
    if (notif.status === "sent") {
      return { status: "already_sent" };
    }
    if (notif.status === "sending" && notif.lastAttemptAt && Date.now() - new Date(notif.lastAttemptAt).getTime() < 60000) {
      return { status: "in_flight" };
    }

    notif.status = "sending";
    notif.attempts = (notif.attempts || 0) + 1;
    notif.lastAttemptAt = new Date();
    notif.lastError = undefined;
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

    const deliveredSet = new Set(Array.isArray(notif.deliveredRecipients) ? notif.deliveredRecipients : []);
    const targets = getAdminEmails();
    const pendingTargets = targets.filter((email) => !deliveredSet.has(email));
    let lastErr = null;

    for (const email of pendingTargets) {
      try {
        await sendEmail(
          email,
          `URGENT Refund Failed #${orderIdStr.slice(-6)} (${refundRecord.refundId})`,
          adminHtml
        );
        deliveredSet.add(email);
      } catch (err) {
        lastErr = String(err?.message || "Email delivery failed").slice(0, 250);
        console.error("Admin refund failure alert email failed:", lastErr);
      }
    }

    notif.deliveredRecipients = [...deliveredSet];
    const allDelivered = targets.every((email) => deliveredSet.has(email));

    if (allDelivered && targets.length > 0) {
      const sentTime = new Date();
      notif.status = "sent";
      notif.sentAt = sentTime;
      notif.lastError = undefined;
      refundRecord.failedAdminEmailSentAt = sentTime;
      await order.save();
      return { status: "sent" };
    }

    notif.status = "failed";
    notif.lastError = lastErr || "No admin recipients delivered";
    await order.save();
    return { status: "failed", reason: notif.lastError };
  }

  return { status: "ignored" };
};

/**
 * Reconciles Razorpay refunds fetched from payments.fetchMultipleRefund onto the Order
 * without issuing any new refund, clearing stale/uncertain attempts only after Razorpay is verified.
 */
const reconcileOrderRefundsFromGateway = async ({ order, razorpay, customer }) => {
  if (!order.razorpayPaymentId) {
    throw new Error("Order has no Razorpay payment ID");
  }
  if (!razorpay?.payments?.fetchMultipleRefund) {
    throw new Error("Razorpay SDK fetchMultipleRefund is unavailable");
  }

  const response = await razorpay.payments.fetchMultipleRefund(order.razorpayPaymentId, { count: 100 });
  const gatewayRefunds = Array.isArray(response?.items) ? response.items : [];
  const activeAttempt = order.activeRefundAttempt;

  const syncedRefunds = [];
  let matchedAttemptRefund = null;

  for (const rzpRefund of gatewayRefunds) {
    if (!rzpRefund || !rzpRefund.id) continue;
    if (rzpRefund.payment_id && rzpRefund.payment_id !== order.razorpayPaymentId) continue;

    const amountPaise = Number(rzpRefund.amount);
    const currency = rzpRefund.currency || "INR";
    const rawStatus = String(rzpRefund.status || "pending").toLowerCase();
    const mappedStatus =
      rawStatus === "processed"
        ? "processed"
        : rawStatus === "failed"
          ? "failed"
          : "processing";

    if (currency !== "INR" || !validateWebhookRefundAmount(order, rzpRefund.id, amountPaise, mappedStatus)) {
      continue;
    }

    const rzpAttemptId = rzpRefund.receipt || rzpRefund.notes?.attemptId;
    if (activeAttempt && rzpAttemptId === activeAttempt.attemptId) {
      matchedAttemptRefund = rzpRefund;
    }

    const eventDate = Number.isFinite(Number(rzpRefund.created_at)) && Number(rzpRefund.created_at) > 0
      ? new Date(Number(rzpRefund.created_at) * 1000)
      : new Date();
    const failureReason =
      mappedStatus === "failed"
        ? [rzpRefund.error_code, rzpRefund.error_description].filter(Boolean).join(": ") || "Razorpay reported refund failure"
        : undefined;

    const { record, downgradedOrSkipped } = upsertRefundRecord(order, {
      refundId: rzpRefund.id,
      attemptId: rzpAttemptId,
      paymentId: rzpRefund.payment_id || order.razorpayPaymentId,
      amountInr: roundInr(amountPaise / 100),
      currency,
      targetStatus: mappedStatus,
      reason: rzpRefund.notes?.reason,
      failureReason,
      eventDate,
    });

    if (!downgradedOrSkipped) {
      syncedRefunds.push({ record, stage: mappedStatus === "processed" ? "processed" : mappedStatus === "failed" ? "failed" : "initiated" });
    }
  }

  // Gateway API responded authoritatively; any prior in_progress/uncertain attempt is now resolved
  // (either matched by an existing Razorpay refund above, or confirmed absent at Razorpay).
  const hadAttempt = Boolean(activeAttempt);
  order.activeRefundAttempt = null;
  computeOrderRefundSummary(order);
  await order.save();

  for (const item of syncedRefunds) {
    await sendRefundNotifications({
      order,
      refundRecord: item.record,
      stage: item.stage,
      customer,
    });
  }

  return {
    matchedAttempt: Boolean(matchedAttemptRefund),
    matchedAttemptRefundId: matchedAttemptRefund?.id || null,
    clearedStaleAttempt: hadAttempt && !matchedAttemptRefund,
    syncedCount: syncedRefunds.length,
    order,
  };
};

module.exports = {
  REFUND_STATUS_RANK,
  REFUND_INITIATED_SUBJECT,
  getRefundInitiatedSubject,
  REFUND_PROCESSED_SUBJECT,
  REFUND_LEASE_MS,
  WEBHOOK_LEASE_MS,
  roundInr,
  toPaise,
  newLeaseToken,
  getCommittedRefundPaise,
  validateWebhookRefundAmount,
  computeOrderRefundSummary,
  getRemainingRefundableInr,
  upsertRefundRecord,
  sanitizeOrderForCustomer,
  acquireWebhookEvent,
  markWebhookEventProcessed,
  markWebhookEventFailed,
  sendRefundNotifications,
  reconcileOrderRefundsFromGateway,
};
