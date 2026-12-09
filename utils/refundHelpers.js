const crypto = require("crypto");
const Order = require("../models/Order");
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

const getOrderMaxRefundablePaise = (order) => {
  const capturedPaise = Number(order?.capturedAmountPaise);
  if (Number.isFinite(capturedPaise) && capturedPaise > 0) {
    return Math.round(capturedPaise);
  }
  return toPaise(order?.totalAmount);
};

/**
 * Validates whether an incoming webhook refund amount stays within the captured payment amount.
 */
const validateWebhookRefundAmount = (order, refundId, amountPaise, targetStatus) => {
  const maxOrderPaise = getOrderMaxRefundablePaise(order);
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
  let latestRefund = list[0];
  let latestTime = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < list.length; i += 1) {
    const candidate = list[i];
    const parsed = candidate?.initiatedAt ? new Date(candidate.initiatedAt).getTime() : 0;
    const candidateTime = Number.isFinite(parsed) ? parsed : 0;
    if (candidateTime >= latestTime) {
      latestRefund = candidate;
      latestTime = candidateTime;
    }
  }

  const hasFailedNotification = list.some((r) => {
    const notifs = r?.notifications;
    if (!notifs) return false;
    return (
      notifs.initiated?.status === "failed" ||
      notifs.processed?.status === "failed" ||
      notifs.failedAdmin?.status === "failed"
    );
  });

  const hasProcessing = list.some((r) => r.status === "processing");
  const hasPending = list.some((r) => r.status === "pending");
  const hasProcessed = list.some((r) => r.status === "processed");

  if (hasProcessing) {
    order.refundStatus = "processing";
    order.refundNotificationNeedsAttention = Boolean(hasUncertainAttempt || hasFailedNotification);
    order.refundFailureReason = hasUncertainAttempt ? order.activeRefundAttempt.errorMessage : undefined;
  } else if (hasPending) {
    order.refundStatus = "pending";
    order.refundNotificationNeedsAttention = Boolean(hasUncertainAttempt || hasFailedNotification);
    order.refundFailureReason = hasUncertainAttempt ? order.activeRefundAttempt.errorMessage : undefined;
  } else if (latestRefund.status === "failed") {
    order.refundStatus = "failed";
    order.refundNotificationNeedsAttention = true;
    order.refundFailureReason = latestRefund.failureReason || "Refund failed in Razorpay";
  } else if (hasProcessed) {
    order.refundStatus = "processed";
    order.refundNotificationNeedsAttention = Boolean(hasUncertainAttempt || hasFailedNotification);
    order.refundFailureReason = hasUncertainAttempt ? order.activeRefundAttempt.errorMessage : undefined;
  } else {
    order.refundStatus = "none";
    order.refundNotificationNeedsAttention = Boolean(hasUncertainAttempt || hasFailedNotification);
    order.refundFailureReason = hasUncertainAttempt ? order.activeRefundAttempt.errorMessage : undefined;
  }

  order.refundId = latestRefund.refundId;
  order.refundAmount = nonFailedTotalInr;

  const initiatedDates = list.map((r) => r.initiatedAt).filter(Boolean).sort((a, b) => new Date(a) - new Date(b));
  const processedDates = list.map((r) => r.processedAt).filter(Boolean).sort((a, b) => new Date(a) - new Date(b));
  const latestFailed = latestRefund.status === "failed" ? latestRefund.failedAt : undefined;

  if (initiatedDates.length > 0) order.refundInitiatedAt = initiatedDates[0];
  if (processedDates.length > 0) order.refundProcessedAt = processedDates[processedDates.length - 1];
  order.refundFailedAt = latestFailed;

  return order;
};

/**
 * Computes remaining refundable INR for an order based on non-failed refunds
 * (and optionally excluding/including an active uncertain attempt).
 */
const getRemainingRefundableInr = (order, { includePendingAttempt = false } = {}) => {
  const maxOrderPaise = getOrderMaxRefundablePaise(order);
  let committedPaise = getCommittedRefundPaise(order);
  if (includePendingAttempt && order?.activeRefundAttempt?.amount) {
    committedPaise += toPaise(order.activeRefundAttempt.amount);
  }
  return Math.max(0, roundInr((maxOrderPaise - committedPaise) / 100));
};

/**
 * Applies an optimistic-concurrency mutation against the latest DB Order snapshot,
 * retrying automatically if a concurrent write bumped the document version.
 */
const updateOrderWithRetry = async (orderId, mutateFn, maxAttempts = 5) => {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const freshOrder = await Order.findById(orderId);
    if (!freshOrder) {
      return { order: null, result: null };
    }
    const result = await mutateFn(freshOrder);
    if (result && result.abort === true) {
      return { order: freshOrder, result };
    }
    try {
      await freshOrder.save();
      return { order: freshOrder, result };
    } catch (err) {
      if (err?.name === "VersionError" && attempt < maxAttempts) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }
  throw lastError;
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
    const persistedRecord =
      order.refunds.find((r) => r.refundId === refundId) ||
      order.refunds[order.refunds.length - 1];
    computeOrderRefundSummary(order);
    return { record: persistedRecord, downgradedOrSkipped: false };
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
    { returnDocument: "after" }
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
  const maxRefundableInr = roundInr(getOrderMaxRefundablePaise(order) / 100);
  const isPartial = toPaise(refundRecord.amount) < getOrderMaxRefundablePaise(order);
  const customerName = customer?.username || order.customerName || "Customer";

  const inspectClaimFailure = async (notifKey) => {
    const latestOrder = await Order.findById(order._id);
    const latestRecord = latestOrder?.refunds?.find((r) => r.refundId === refundRecord.refundId);
    if (!latestRecord) return { status: "skipped" };
    const latestNotifs = ensureNotificationShape(latestRecord);
    const latestNotif = latestNotifs[notifKey];
    if (latestNotif.status === "sent") {
      return { status: "already_sent" };
    }
    if (
      stage === "initiated" &&
      (latestRecord.status === "processed" ||
        latestRecord.status === "failed" ||
        latestNotifs.processed.status === "sent")
    ) {
      return { status: "superseded" };
    }
    if (stage === "failed" && latestRecord.status === "processed") {
      return { status: "superseded" };
    }
    if (latestNotif.status === "sending") {
      return { status: "in_flight" };
    }
    return { status: "skipped" };
  };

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

    const now = new Date();
    const staleBefore = new Date(now.getTime() - 60000);
    const statusKey = `notifications.${notifKey}.status`;
    const lastAttemptKey = `notifications.${notifKey}.lastAttemptAt`;
    const elemQuery = {
      refundId: refundRecord.refundId,
      [statusKey]: { $ne: "sent" },
      $or: [
        { [statusKey]: { $ne: "sending" } },
        { [lastAttemptKey]: null },
        { [lastAttemptKey]: { $exists: false } },
        { [lastAttemptKey]: { $lte: staleBefore } },
      ],
    };
    if (stage === "initiated") {
      elemQuery.status = { $nin: ["processed", "failed"] };
      elemQuery["notifications.processed.status"] = { $ne: "sent" };
    }

    const claimedOrder = await Order.findOneAndUpdate(
      {
        _id: order._id,
        refunds: { $elemMatch: elemQuery },
      },
      {
        $set: {
          [`refunds.$.notifications.${notifKey}.status`]: "sending",
          [`refunds.$.notifications.${notifKey}.lastAttemptAt`]: now,
        },
        $unset: {
          [`refunds.$.notifications.${notifKey}.lastError`]: "",
        },
        $inc: {
          [`refunds.$.notifications.${notifKey}.attempts`]: 1,
        },
      },
      { returnDocument: "after" }
    );

    if (!claimedOrder) {
      return inspectClaimFailure(notifKey);
    }

    const claimedRecord =
      claimedOrder.refunds?.find((r) => r.refundId === refundRecord.refundId) || refundRecord;

    if (!customer || !customer.email) {
      await updateOrderWithRetry(order._id, (freshOrder) => {
        const rec = freshOrder.refunds?.find((r) => r.refundId === refundRecord.refundId);
        if (rec) {
          const targetNotif = ensureNotificationShape(rec)[notifKey];
          targetNotif.status = "failed";
          targetNotif.lastError = "Missing customer email";
        }
        computeOrderRefundSummary(freshOrder);
      });
      console.warn(`Refund ${stage} email skipped: missing customer email for order ${orderIdStr}`);
      return { status: "failed", reason: "missing_email" };
    }

    const subject =
      stage === "initiated" ? getRefundInitiatedSubject(orderIdStr) : REFUND_PROCESSED_SUBJECT;
    const html =
      stage === "initiated"
        ? getRefundInitiatedEmail({
            customerName,
            orderId: orderIdStr,
            refundId: claimedRecord.refundId,
            paymentId: claimedRecord.paymentId || claimedOrder.razorpayPaymentId || "",
            refundAmount: claimedRecord.amount,
            orderTotalAmount: maxRefundableInr,
            initiatedAt: claimedRecord.initiatedAt || new Date(),
            isPartial,
          })
        : getRefundProcessedEmail({
            customerName,
            orderId: orderIdStr,
            refundId: claimedRecord.refundId,
            refundAmount: claimedRecord.amount,
            orderTotalAmount: maxRefundableInr,
            processedAt: claimedRecord.processedAt || new Date(),
            isPartial,
          });

    try {
      await sendEmail(customer.email, subject, html);
      const sentTime = new Date();
      await updateOrderWithRetry(order._id, (freshOrder) => {
        const rec = freshOrder.refunds?.find((r) => r.refundId === refundRecord.refundId);
        if (rec) {
          const targetNotif = ensureNotificationShape(rec)[notifKey];
          targetNotif.status = "sent";
          targetNotif.sentAt = sentTime;
          targetNotif.lastError = undefined;
          rec[legacyField] = sentTime;
        }
        computeOrderRefundSummary(freshOrder);
      });
      return { status: "sent" };
    } catch (err) {
      const errMsg = String(err?.message || "Email delivery failed").slice(0, 250);
      await updateOrderWithRetry(order._id, (freshOrder) => {
        const rec = freshOrder.refunds?.find((r) => r.refundId === refundRecord.refundId);
        if (rec) {
          const targetNotif = ensureNotificationShape(rec)[notifKey];
          targetNotif.status = "failed";
          targetNotif.lastError = errMsg;
        }
        computeOrderRefundSummary(freshOrder);
      });
      console.error(`Refund ${stage} email failed:`, errMsg);
      return { status: "failed", reason: errMsg };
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

    const now = new Date();
    const staleBefore = new Date(now.getTime() - 60000);
    const elemQuery = {
      refundId: refundRecord.refundId,
      status: { $ne: "processed" },
      "notifications.failedAdmin.status": { $ne: "sent" },
      $or: [
        { "notifications.failedAdmin.status": { $ne: "sending" } },
        { "notifications.failedAdmin.lastAttemptAt": null },
        { "notifications.failedAdmin.lastAttemptAt": { $exists: false } },
        { "notifications.failedAdmin.lastAttemptAt": { $lte: staleBefore } },
      ],
    };

    const claimedOrder = await Order.findOneAndUpdate(
      {
        _id: order._id,
        refunds: { $elemMatch: elemQuery },
      },
      {
        $set: {
          "refunds.$.notifications.failedAdmin.status": "sending",
          "refunds.$.notifications.failedAdmin.lastAttemptAt": now,
        },
        $unset: {
          "refunds.$.notifications.failedAdmin.lastError": "",
        },
        $inc: {
          "refunds.$.notifications.failedAdmin.attempts": 1,
        },
      },
      { returnDocument: "after" }
    );

    if (!claimedOrder) {
      return inspectClaimFailure("failedAdmin");
    }

    const claimedRecord =
      claimedOrder.refunds?.find((r) => r.refundId === refundRecord.refundId) || refundRecord;
    const claimedNotif = ensureNotificationShape(claimedRecord).failedAdmin;

    const adminHtml = getAdminRefundFailedAlert({
      orderId: orderIdStr,
      customerName,
      refundId: claimedRecord.refundId,
      paymentId: claimedRecord.paymentId || claimedOrder.razorpayPaymentId,
      refundAmount: claimedRecord.amount,
      orderTotalAmount: maxRefundableInr,
      failedAt: claimedRecord.failedAt || new Date(),
      failureReason: claimedRecord.failureReason,
      isPartial,
    });

    const deliveredSet = new Set(Array.isArray(claimedNotif.deliveredRecipients) ? claimedNotif.deliveredRecipients : []);
    const targets = getAdminEmails();
    const pendingTargets = targets.filter((email) => !deliveredSet.has(email));
    let lastErr = null;

    for (const email of pendingTargets) {
      try {
        await sendEmail(
          email,
          `URGENT Refund Failed #${orderIdStr.slice(-6)} (${claimedRecord.refundId})`,
          adminHtml
        );
        deliveredSet.add(email);
      } catch (err) {
        lastErr = String(err?.message || "Email delivery failed").slice(0, 250);
        console.error("Admin refund failure alert email failed:", lastErr);
      }
    }

    const deliveredList = [...deliveredSet];
    const allDelivered = targets.every((email) => deliveredSet.has(email));

    if (allDelivered && targets.length > 0) {
      const sentTime = new Date();
      await updateOrderWithRetry(order._id, (freshOrder) => {
        const rec = freshOrder.refunds?.find((r) => r.refundId === refundRecord.refundId);
        if (rec) {
          const targetNotif = ensureNotificationShape(rec).failedAdmin;
          targetNotif.deliveredRecipients = deliveredList;
          targetNotif.status = "sent";
          targetNotif.sentAt = sentTime;
          targetNotif.lastError = undefined;
          rec.failedAdminEmailSentAt = sentTime;
        }
        computeOrderRefundSummary(freshOrder);
      });
      return { status: "sent" };
    }

    const failureText = lastErr || "No admin recipients delivered";
    await updateOrderWithRetry(order._id, (freshOrder) => {
      const rec = freshOrder.refunds?.find((r) => r.refundId === refundRecord.refundId);
      if (rec) {
        const targetNotif = ensureNotificationShape(rec).failedAdmin;
        targetNotif.deliveredRecipients = deliveredList;
        targetNotif.status = "failed";
        targetNotif.lastError = failureText;
      }
      computeOrderRefundSummary(freshOrder);
    });
    return { status: "failed", reason: failureText };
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
  const gatewayRefunds = Array.isArray(response?.items) ? [...response.items].reverse() : [];
  const activeAttempt = order.activeRefundAttempt;

  const { order: updatedOrder, result } = await updateOrderWithRetry(order._id, (freshOrder) => {
    const syncedRefunds = [];
    let matchedAttemptRefund = null;
    const freshActiveAttempt = freshOrder.activeRefundAttempt;

    for (const rzpRefund of gatewayRefunds) {
      if (!rzpRefund || !rzpRefund.id) continue;
      if (rzpRefund.payment_id && rzpRefund.payment_id !== freshOrder.razorpayPaymentId) continue;

      const amountPaise = Number(rzpRefund.amount);
      const currency = rzpRefund.currency || "INR";
      const rawStatus = String(rzpRefund.status || "pending").toLowerCase();
      const mappedStatus =
        rawStatus === "processed"
          ? "processed"
          : rawStatus === "failed"
            ? "failed"
            : "processing";

      if (currency !== "INR" || !validateWebhookRefundAmount(freshOrder, rzpRefund.id, amountPaise, mappedStatus)) {
        continue;
      }

      const rzpAttemptId = rzpRefund.receipt || rzpRefund.notes?.attemptId;
      if (
        (activeAttempt && rzpAttemptId === activeAttempt.attemptId) ||
        (freshActiveAttempt && rzpAttemptId === freshActiveAttempt.attemptId)
      ) {
        matchedAttemptRefund = rzpRefund;
      }

      const eventDate = Number.isFinite(Number(rzpRefund.created_at)) && Number(rzpRefund.created_at) > 0
        ? new Date(Number(rzpRefund.created_at) * 1000)
        : new Date();
      const failureReason =
        mappedStatus === "failed"
          ? [rzpRefund.error_code, rzpRefund.error_description].filter(Boolean).join(": ") || "Razorpay reported refund failure"
          : undefined;

      const { record, downgradedOrSkipped } = upsertRefundRecord(freshOrder, {
        refundId: rzpRefund.id,
        attemptId: rzpAttemptId,
        paymentId: rzpRefund.payment_id || freshOrder.razorpayPaymentId,
        amountInr: roundInr(amountPaise / 100),
        currency,
        targetStatus: mappedStatus,
        reason: rzpRefund.notes?.reason,
        failureReason,
        eventDate,
      });

      if (!downgradedOrSkipped) {
        syncedRefunds.push({
          refundId: record.refundId,
          stage: mappedStatus === "processed" ? "processed" : mappedStatus === "failed" ? "failed" : "initiated",
        });
      }
    }

    const hadAttempt = Boolean(freshOrder.activeRefundAttempt || activeAttempt);
    if (
      freshOrder.activeRefundAttempt &&
      (!activeAttempt || freshOrder.activeRefundAttempt.leaseToken === activeAttempt.leaseToken)
    ) {
      freshOrder.activeRefundAttempt = null;
    }
    computeOrderRefundSummary(freshOrder);

    return {
      syncedRefunds,
      matchedAttemptRefund,
      hadAttempt,
    };
  });

  if (!updatedOrder || !result) {
    throw new Error("Order not found during reconciliation");
  }

  for (const item of result.syncedRefunds) {
    const latestOrder = await Order.findById(updatedOrder._id);
    const latestRecord = latestOrder?.refunds?.find((r) => r.refundId === item.refundId);
    if (!latestOrder || !latestRecord) continue;
    await sendRefundNotifications({
      order: latestOrder,
      refundRecord: latestRecord,
      stage: item.stage,
      customer,
    });
  }

  const finalOrder = (await Order.findById(updatedOrder._id)) || updatedOrder;

  return {
    matchedAttempt: Boolean(result.matchedAttemptRefund),
    matchedAttemptRefundId: result.matchedAttemptRefund?.id || null,
    clearedStaleAttempt: result.hadAttempt && !result.matchedAttemptRefund,
    syncedCount: result.syncedRefunds.length,
    order: finalOrder,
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
  getOrderMaxRefundablePaise,
  validateWebhookRefundAmount,
  computeOrderRefundSummary,
  getRemainingRefundableInr,
  updateOrderWithRetry,
  upsertRefundRecord,
  sanitizeOrderForCustomer,
  acquireWebhookEvent,
  markWebhookEventProcessed,
  markWebhookEventFailed,
  sendRefundNotifications,
  reconcileOrderRefundsFromGateway,
};
