const mongoose = require("mongoose");

const webhookEventSchema = new mongoose.Schema({
  eventId: { type: String, required: true, unique: true },
  event: { type: String, required: true },
  refundId: { type: String },
  paymentId: { type: String },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order" },
  processedAt: { type: Date, default: Date.now },
});

const WebhookEvent = mongoose.model("WebhookEvent", webhookEventSchema);
module.exports = WebhookEvent;
