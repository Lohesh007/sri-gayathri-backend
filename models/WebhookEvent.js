const mongoose = require("mongoose");

const webhookEventSchema = new mongoose.Schema({
  eventId: { type: String, required: true, unique: true },
  event: { type: String, required: true },
  refundId: { type: String },
  paymentId: { type: String },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order" },
  status: {
    type: String,
    enum: ["received", "processing", "processed", "failed"],
    default: "received",
  },
  attempts: { type: Number, default: 0 },
  leaseToken: { type: String },
  leaseExpiresAt: { type: Date },
  lastError: { type: String },
  receivedAt: { type: Date, default: Date.now },
  processedAt: { type: Date },
});

const WebhookEvent = mongoose.model("WebhookEvent", webhookEventSchema);
module.exports = WebhookEvent;
