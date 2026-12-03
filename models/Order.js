const mongoose = require("mongoose");

const refundRecordSchema = new mongoose.Schema(
  {
    refundId: { type: String, required: true },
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
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema({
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

  totalAmount: { type: Number, required: true },

  // NEW FIELDS (required for admin/order notification)
  customerName: { type: String },        // auto filled from user.username
  mobile: { type: String },              // auto filled from user.mobile
  address: { type: String },             // auto filled from user.address
  deliveryInstructions: { type: String }, // User custom notes for delivery
  
  status: { type: String, default: "Pending" },
  razorpayOrderId: { type: String },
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
  refundInFlight: { type: Boolean, default: false },
  refundLockAt: { type: Date },
  refunds: { type: [refundRecordSchema], default: [] },

  createdAt: { type: Date, default: Date.now },
});

const Order = mongoose.model("Order", orderSchema);
module.exports = Order;
