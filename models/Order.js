const mongoose = require("mongoose");

const notificationStateSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["not_sent", "sending", "sent", "failed"],
      default: "not_sent",
    },
    attempts: { type: Number, default: 0 },
    lastAttemptAt: { type: Date },
    sentAt: { type: Date },
    lastError: { type: String },
    deliveredRecipients: { type: [String], default: [] },
  },
  { _id: false }
);

const refundRecordSchema = new mongoose.Schema(
  {
    refundId: { type: String, required: true },
    attemptId: { type: String },
    paymentId: { type: String },
    amount: { type: Number, required: true },
    currency: { type: String, default: "INR" },
    status: {
      type: String,
      enum: ["pending", "processing", "processed", "failed"],
      default: "pending",
    },
    reason: { type: String },
    failureReason: { type: String },
    initiatedAt: { type: Date, default: Date.now },
    processedAt: { type: Date },
    failedAt: { type: Date },
    initiatedEmailSentAt: { type: Date },
    processedEmailSentAt: { type: Date },
    failedAdminEmailSentAt: { type: Date },
    notifications: {
      initiated: { type: notificationStateSchema, default: () => ({ status: "not_sent", attempts: 0 }) },
      processed: { type: notificationStateSchema, default: () => ({ status: "not_sent", attempts: 0 }) },
      failedAdmin: { type: notificationStateSchema, default: () => ({ status: "not_sent", attempts: 0, deliveredRecipients: [] }) },
    },
  },
  { _id: false }
);

const activeRefundAttemptSchema = new mongoose.Schema(
  {
    attemptId: { type: String, required: true },
    amount: { type: Number, required: true },
    reason: { type: String },
    status: {
      type: String,
      enum: ["in_progress", "uncertain"],
      default: "in_progress",
    },
    leaseToken: { type: String, required: true },
    startedAt: { type: Date, default: Date.now },
    heartbeatAt: { type: Date, default: Date.now },
    leaseExpiresAt: { type: Date },
    errorMessage: { type: String },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    user: { 
      type: mongoose.Schema.Types.ObjectId, 
      ref: "User", 
      required: true 
    },

    items: [
      {
        productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product" },
        name: String,
        price: Number,
        quantity: { type: Number, default: 1 },
        image: String,
      },
    ],

    subtotal: { type: Number },
    shippingCharge: { type: Number, default: 0 },
    totalAmount: { type: Number, required: true },
    capturedAmountPaise: { type: Number },
    capturedCurrency: { type: String },

    // NEW FIELDS (required for admin/order notification)
    customerName: { type: String },        // auto filled from user.username
    mobile: { type: String },              // auto filled from user.mobile
    address: { type: String },             // auto filled from user.address
    pincode: { type: String },
    deliveryInstructions: { type: String }, // User custom notes for delivery
    deliveryEstimate: {
      status: {
        type: String,
        enum: ["calculated", "unavailable"],
        default: "unavailable",
      },
      label: { type: String },
      zone: { type: String },
      zoneName: { type: String },
      band: { type: String },
      district: { type: String },
      state: { type: String },
      minDays: { type: Number },
      maxDays: { type: Number },
      source: { type: String },
      isApproximate: { type: Boolean },
      origin: { type: String },
      reason: { type: String },
      message: { type: String },
      calculatedAt: { type: Date },
    },
    
    status: { type: String, default: "Pending" },
    razorpayOrderId: { type: String, index: true },
    razorpayPaymentId: { type: String, unique: true, sparse: true },

    // Refund lifecycle fields (kept strictly separate from order cancellation status)
    refundStatus: {
      type: String,
      enum: ["none", "pending", "processing", "processed", "failed"],
      default: "none",
    },
    refundId: { type: String },
    refundAmount: { type: Number, default: 0 },
    refundInitiatedAt: { type: Date },
    refundProcessedAt: { type: Date },
    refundFailedAt: { type: Date },
    refundFailureReason: { type: String },
    refundNotificationNeedsAttention: { type: Boolean, default: false },
    activeRefundAttempt: { type: activeRefundAttemptSchema, default: null },
    refunds: { type: [refundRecordSchema], default: [] },

    createdAt: { type: Date, default: Date.now },
  },
  { optimisticConcurrency: true }
);

const Order = mongoose.model("Order", orderSchema);
module.exports = Order;
