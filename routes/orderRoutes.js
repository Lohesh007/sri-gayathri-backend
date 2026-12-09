const express = require("express");
const router = express.Router();
const Order = require("../models/Order");
const Cart = require("../models/Cart");
const Product = require("../models/Product");
const authenticate = require("../middleware/authMiddleware");
const isAdmin = require("../middleware/isAdmin");
const sendEmail = require("../utils/sendEmail");
const { sanitizeOrderForCustomer } = require("../utils/refundHelpers");
const {
  getCustomerOrderReceipt,
  getOrderStatusUpdateEmail,
  getAdminNewOrderAlert,
  getAdminShippingUpdateAlert,
  getAdminOrderCancelledAlert,
  getAdminReconciliationAlert
} = require("../utils/emailTemplates");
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


const { getAdminEmails } = require("../config/adminEmails");
const { estimateDeliveryFromVelankanni, getDeliveryZoneCatalog } = require("../utils/deliveryEstimator");
const rateLimit = require("express-rate-limit");

const deliveryEstimateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  message: { message: "Too many delivery estimate requests. Please wait a moment and try again." },
});

/* ======================================================
      0️⃣  DELIVERY ZONES & TIMEFRAME ESTIMATE (OFFLINE)
   ====================================================== */
router.get("/delivery-zones", (_req, res) => {
  try {
    res.json(getDeliveryZoneCatalog());
  } catch (error) {
    console.error("Delivery zone catalog error:", error);
    res.status(500).json({ message: "Failed to load delivery zone catalog" });
  }
});

router.post("/delivery-estimate", deliveryEstimateLimiter, async (req, res) => {
  try {
    const { pincode, address, state, district } = req.body || {};
    if (pincode !== undefined && pincode !== null && typeof pincode !== "string" && typeof pincode !== "number") {
      return res.status(400).json({ message: "Invalid PIN code format" });
    }
    if (address !== undefined && typeof address !== "string") {
      return res.status(400).json({ message: "Invalid delivery address" });
    }
    if (state !== undefined && state !== null && typeof state !== "string") {
      return res.status(400).json({ message: "Invalid state selection" });
    }
    if (district !== undefined && district !== null && typeof district !== "string") {
      return res.status(400).json({ message: "Invalid district selection" });
    }
    const result = await estimateDeliveryFromVelankanni({
      pincode,
      address: typeof address === "string" ? address : "",
      state: typeof state === "string" ? state : "",
      district: typeof district === "string" ? district : "",
    });
    if (
      result.reason === "INVALID_PINCODE" ||
      result.reason === "INVALID_STATE" ||
      result.reason === "INVALID_DISTRICT"
    ) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (error) {
    console.error("Delivery estimate error:", error);
    res.status(500).json({ message: "Failed to check delivery estimate" });
  }
});

/* ======================================================
      1️⃣  PLACE ORDER  (AFTER PAYMENT SUCCESS)
   ====================================================== */
router.post("/place", authenticate, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, deliveryInstructions } = req.body || {};

    if (
      typeof razorpay_order_id !== "string" || !razorpay_order_id ||
      typeof razorpay_payment_id !== "string" || !razorpay_payment_id ||
      typeof razorpay_signature !== "string" || !razorpay_signature
    ) {
      return res.status(400).json({ message: "Missing payment details" });
    }

    if (deliveryInstructions !== undefined && typeof deliveryInstructions !== "string") {
      return res.status(400).json({ message: "Invalid delivery instructions" });
    }
    const cleanInstructions = typeof deliveryInstructions === "string"
      ? deliveryInstructions.trim().slice(0, 500)
      : undefined;

    if (!process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ message: "Payment verification is not configured" });
    }

    // Verify Razorpay Payment Signature
    const hmac = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET);
    hmac.update(razorpay_order_id + "|" + razorpay_payment_id);
    const generatedSignature = hmac.digest("hex");

    const suppliedSignature = Buffer.from(razorpay_signature, "utf8");
    const expectedSignature = Buffer.from(generatedSignature, "utf8");
    if (suppliedSignature.length !== expectedSignature.length || !crypto.timingSafeEqual(suppliedSignature, expectedSignature)) {
      return res.status(400).json({ message: "Invalid payment signature" });
    }

    // Payment must match a pending order created for the current account.
    const existingOrder = await Order.findOne({ razorpayOrderId: razorpay_order_id });
    if (!existingOrder || existingOrder.user.toString() !== req.user._id.toString()) {
      return res.status(400).json({ message: "Payment order not found for this account" });
    }
    if (existingOrder.status !== "PendingPayment") {
      if (existingOrder.razorpayPaymentId === razorpay_payment_id) {
        if (existingOrder.status === "ProcessingPayment") {
          return res.status(409).json({ message: "Payment is already being processed", orderId: existingOrder._id });
        }
        if (existingOrder.status === "StockIssue" || existingOrder.status === "PaymentMismatch") {
          return res.status(409).json({
            message: "Payment received, but manual support review is required. Please contact support with your Order ID.",
            orderId: existingOrder._id,
            order: sanitizeOrderForCustomer(existingOrder),
          });
        }
        return res.json({ message: "Order placed successfully", order: sanitizeOrderForCustomer(existingOrder) });
      }
      return res.status(409).json({ message: "This order has already been processed with a different payment" });
    }

    // Check for double spending / payment replay attack across orders
    const duplicatePayment = await Order.findOne({ razorpayPaymentId: razorpay_payment_id });
    if (duplicatePayment) {
      return res.status(409).json({ message: "This payment has already been processed for an order" });
    }

    // Use the saved checkout snapshot rather than mutable cart contents.
    const paidItems = existingOrder.items;
    if (!paidItems || paidItems.length === 0) return res.status(400).json({ message: "Pending order has no items" });
    const finalInstructions = cleanInstructions !== undefined
      ? cleanInstructions
      : (existingOrder.deliveryInstructions || "");

    // Atomically claim this pending payment into an intermediate ProcessingPayment state
    // so valid payments are never lost and orders never falsely reach Pending on DB/stock errors.
    const order = await Order.findOneAndUpdate(
      { _id: existingOrder._id, status: "PendingPayment", user: req.user._id },
      { $set: { status: "ProcessingPayment", razorpayPaymentId: razorpay_payment_id, deliveryInstructions: finalInstructions } },
      { returnDocument: "after" }
    );
    if (!order) {
      const currentOrder = await Order.findById(existingOrder._id);
      if (currentOrder && currentOrder.razorpayPaymentId === razorpay_payment_id) {
        if (currentOrder.status === "StockIssue" || currentOrder.status === "PaymentMismatch") {
          return res.status(409).json({
            message: "Payment received, but stock changed. Please contact support.",
            orderId: currentOrder._id,
          });
        }
        if (currentOrder.status === "ProcessingPayment") {
          return res.status(409).json({ message: "Payment is already being processed", orderId: currentOrder._id });
        }
        return res.json({ message: "Order placed successfully", order: sanitizeOrderForCustomer(currentOrder) });
      }
      return res.status(409).json({ message: "Payment is already being processed" });
    }

    // Decrement stock from the immutable checkout snapshot with rollback on stock conflict or DB error.
    const decremented = [];
    const recordStockOrDbFailure = async (reason) => {
      for (const prior of decremented) {
        try {
          await Product.updateOne({ _id: prior.productId }, { $inc: { stock: prior.quantity } });
        } catch (rbErr) {
          console.error("Rollback stock error for product", prior.productId, rbErr.message);
        }
      }
      try {
        await Order.updateOne({ _id: order._id }, { $set: { status: "StockIssue" } });
      } catch (statusErr) {
        console.error("Failed to mark StockIssue for paid order", order._id.toString(), statusErr.message);
      }
      console.error("Payment captured but fulfillment failed for order", order._id.toString(), reason);
      const reconHtml = getAdminReconciliationAlert(
        order._id.toString(),
        order.customerName,
        order.mobile,
        order.totalAmount,
        "StockIssue",
        razorpay_payment_id,
        reason
      );
      (async () => {
        for (const email of getAdminEmails()) {
          try {
            await sendEmail(email, `URGENT Reconciliation Required #${order._id.toString().slice(-6)} (StockIssue)`, reconHtml);
          } catch (err) {
            console.error("Reconciliation email failed:", err.message);
          }
        }
      })();
    };

    try {
      for (const item of paidItems) {
        const validQty = Number.isInteger(item.quantity) && item.quantity >= 1;
        const stockUpdate = validQty
          ? await Product.updateOne(
              { _id: item.productId, stock: { $gte: item.quantity } },
              { $inc: { stock: -item.quantity } }
            )
          : { modifiedCount: 0 };

        if (stockUpdate.modifiedCount !== 1) {
          await recordStockOrDbFailure(`Insufficient stock during /orders/place for ${item.name} (qty ${item.quantity})`);
          return res.status(409).json({
            message: `Payment received, but stock changed for ${item.name}. Our team has been notified for manual fulfillment or refund (Order #${order._id.toString().slice(-6)}).`,
            orderId: order._id,
          });
        }
        decremented.push({ productId: item.productId, quantity: item.quantity });
      }

      // Mark order Pending only after all stock decrements succeed.
      await Order.updateOne(
        { _id: order._id, status: "ProcessingPayment" },
        { $set: { status: "Pending" } }
      );
      order.status = "Pending";
    } catch (dbErr) {
      await recordStockOrDbFailure(`Database failure during order fulfillment: ${dbErr.message}`);
      return res.status(500).json({
        message: `Payment received, but an error occurred finalizing your order. Our team has been notified (Order #${order._id.toString().slice(-6)}).`,
        orderId: order._id,
      });
    }

    // Clear user's cart after successful order & stock decrement (non-fatal)
    try {
      await Cart.updateOne({ user: req.user._id }, { $set: { items: [] } });
    } catch (cartErr) {
      console.error("Order placement cart cleanup failed:", cartErr.message);
    }

    const totalAmount = order.totalAmount;
    const productListTable = paidItems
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
      subtotal: order.subtotal,
      shippingCharge: order.shippingCharge,
      deliveryEstimate: order.deliveryEstimate,
    };

    // Prepare email HTML templates
    const adminEmailHtml = getAdminNewOrderAlert(
      order._id.toString(),
      order.customerName,
      order.mobile,
      order.address,
      productListTable,
      totalAmount,
      order.deliveryInstructions,
      false,
      orderBreakdown
    );

    const customerEmailHtml = getCustomerOrderReceipt(
      order.customerName,
      order._id.toString(),
      order.address,
      order.mobile,
      productListTable,
      totalAmount,
      order.deliveryInstructions,
      orderBreakdown
    );

    // Send response immediately so customer gets instant confirmation!
    res.json({ message: "Order placed successfully", order: sanitizeOrderForCustomer(order) });

    // Send emails in background (non-blocking)
    (async () => {
      for (const email of getAdminEmails()) {
        try {
          await sendEmail(email, `New Order Received #${order._id.toString().slice(-6)}`, adminEmailHtml);
        } catch (adminEmailErr) {
          console.error("Admin order notification email failed:", adminEmailErr);
        }
      }

      if (req.user && req.user.email) {
        try {
          await sendEmail(req.user.email, `Order Confirmation & Receipt #${order._id.toString().slice(-6)}`, customerEmailHtml);
        } catch (emailErr) {
          console.error("Customer confirmation email failed:", emailErr);
        }
      }
    })();

  } catch (error) {
    if (error && error.code === 11000) {
      return res.status(409).json({ message: "This payment has already been processed for an order" });
    }
    console.error(error);
    res.status(500).json({ message: "Order failed" });
  }
});

/* ======================================================
      2️⃣  GET ALL ORDERS OF LOGGED-IN USER
   ====================================================== */
router.get("/", authenticate, async (req, res) => {
  try {
    const orders = await Order.find({ user: req.user._id, status: { $ne: "PendingPayment" } }).sort({ createdAt: -1 });
    res.json(orders.map(sanitizeOrderForCustomer));
  } catch (error) {
    res.status(500).json({ message: "Failed to load orders" });
  }
});

/* ======================================================
      3️⃣  USER CANCEL ORDER  (ONLY BEFORE SHIPPED)
   ====================================================== */
router.put("/cancel/:id", authenticate, async (req, res) => {
  try {
    const existing = await Order.findById(req.params.id).populate("user", "username email");

    if (!existing) return res.status(404).json({ message: "Order not found" });

    const ownerId = existing.user?._id || existing.user;
    if (!ownerId || ownerId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "You can only cancel your own orders" });
    }

    if (existing.status === "Cancelled") {
      return res.status(400).json({ message: "Order is already cancelled" });
    }

    if (existing.status === "Shipped" || existing.status === "Delivered") {
      return res.status(400).json({ message: "Cannot cancel shipped or delivered orders" });
    }

    if (!["Pending", "Processing"].includes(existing.status)) {
      return res.status(400).json({ message: `Cannot cancel order in ${existing.status} state; please contact support` });
    }

    // Atomically transition to Cancelled so concurrent cancel calls cannot double-restore stock.
    const order = await Order.findOneAndUpdate(
      { _id: req.params.id, user: req.user._id, status: { $in: ["Pending", "Processing"] } },
      { $set: { status: "Cancelled" } },
      { returnDocument: "after" }
    );
    if (!order) {
      return res.status(409).json({ message: "Order status changed; please refresh and try again" });
    }

    // Return stock to inventory exactly once
    for (const item of order.items) {
      if (item.productId && Number.isInteger(item.quantity) && item.quantity > 0) {
        try {
          await Product.findByIdAndUpdate(item.productId, {
            $inc: { stock: item.quantity },
          });
        } catch (stockErr) {
          console.error("Cancel order stock restoration failed:", item.productId, stockErr.message);
        }
      }
    }

    // Send email to customer confirming cancellation
    if (existing.user && existing.user.email) {
      const customerEmailHtml = getOrderStatusUpdateEmail(
        existing.user.username || order.customerName || "Customer",
        order._id.toString(),
        "Cancelled"
      );
      try {
        await sendEmail(existing.user.email, "Order Cancellation Confirmation", customerEmailHtml);
      } catch (emailErr) {
        console.error("Customer cancellation email failed:", emailErr);
      }
    }

    // Send email to admins notifying cancellation
    const adminEmailHtml = getAdminOrderCancelledAlert(
      order._id.toString(),
      order.customerName || (existing.user && existing.user.username) || "Customer",
      order.totalAmount
    );
    for (const email of getAdminEmails()) {
      try {
        await sendEmail(email, `Order Cancelled by Customer #${order._id.toString().slice(-6)}`, adminEmailHtml);
      } catch (adminEmailErr) {
        console.error("Admin cancellation email alert failed:", adminEmailErr);
      }
    }

    res.json({ message: "Order cancelled successfully", order: sanitizeOrderForCustomer(order) });

  } catch (err) {
    res.status(400).json({ message: "Unable to cancel order" });
  }
});

/* ======================================================
      4️⃣  ADMIN UPDATE ORDER STATUS
      Allowed: Pending, Processing, Shipped, Delivered, Cancelled
   ====================================================== */
router.put("/status/:id", authenticate, isAdmin, async (req, res) => {
  try {
    const { status } = req.body || {};

    const allowed = ["Pending", "Processing", "Shipped", "Delivered", "Cancelled"];
    if (!allowed.includes(status)) {
      return res.status(400).json({ message: "Invalid status value" });
    }

    const existing = await Order.findById(req.params.id).populate("user", "username email");
    if (!existing) return res.status(404).json({ message: "Order not found" });

    const oldStatus = existing.status;
    if (oldStatus === "PendingPayment") {
      return res.status(400).json({ message: "Cannot modify status of an unpaid order" });
    }
    if (oldStatus === "Cancelled" || oldStatus === "Delivered") {
      return res.status(400).json({ message: `Cannot change status of a ${oldStatus} order` });
    }
    if (["StockIssue", "PaymentMismatch", "ProcessingPayment"].includes(oldStatus) && status !== "Cancelled") {
      return res.status(400).json({ message: `Orders in ${oldStatus} state can only be marked Cancelled after manual review/refund` });
    }
    if (oldStatus === status) {
      return res.json({ message: "Order status updated", order: existing });
    }

    // Atomically transition from oldStatus -> status to avoid concurrent stock restoration races.
    const order = await Order.findOneAndUpdate(
      { _id: req.params.id, status: oldStatus },
      { $set: { status } },
      { returnDocument: "after" }
    );
    if (!order) {
      return res.status(409).json({ message: "Order status changed concurrently; please refresh" });
    }

    // Return stock ONLY if the previous state had actually decremented stock.
    const stockWasDecremented = ["Pending", "Processing", "Shipped"].includes(oldStatus);
    if (status === "Cancelled" && stockWasDecremented) {
      for (const item of order.items) {
        if (item.productId && Number.isInteger(item.quantity) && item.quantity > 0) {
          await Product.findByIdAndUpdate(item.productId, {
            $inc: { stock: item.quantity }
          });
        }
      }
    }

    // Send email to customer on order status update
    if (existing.user && existing.user.email) {
      const emailHtml = getOrderStatusUpdateEmail(
        existing.user.username || order.customerName || "Customer",
        order._id.toString(),
        status
      );
      try {
        await sendEmail(existing.user.email, `Order Status Updated: ${status}`, emailHtml);
      } catch (emailErr) {
        console.error("Order status update email failed:", emailErr);
      }
    }

    res.json({ message: "Order status updated", order });

  } catch (err) {
    console.error("Error updating order status:", err);
    res.status(400).json({ message: "Unable to update order status" });
  }
});
// GET ALL ORDERS (ADMIN)
router.get("/all", authenticate, isAdmin, async (req, res) => {
  try {
    const orders = await Order.find({ status: { $ne: "PendingPayment" } }).sort({ createdAt: -1 }).populate("user", "username email mobile");
    res.json(orders);
  } catch (err) {
    res.status(500).json({ message: "Failed to load orders" });
  }
});

// 5️⃣ USER UPDATE SHIPPING DETAILS OF PLACED ORDER (ONLY BEFORE SHIPPED)
router.put("/:id/update-shipping", authenticate, async (req, res) => {
  try {
    const { customerName, mobile, address, deliveryInstructions } = req.body || {};
    
    if (typeof address !== "string" || address.trim().length < 5 || address.trim().length > 1000) {
      return res.status(400).json({ message: "Valid delivery address (5–1000 characters) is required" });
    }
    if (typeof mobile !== "string" || !/^\d{10}$/.test(mobile.trim())) {
      return res.status(400).json({ message: "Valid 10-digit mobile number is required" });
    }
    if (typeof customerName !== "string" || customerName.trim().length < 2 || customerName.trim().length > 100) {
      return res.status(400).json({ message: "Valid name (2–100 characters) is required" });
    }
    if (deliveryInstructions !== undefined && typeof deliveryInstructions !== "string") {
      return res.status(400).json({ message: "Invalid delivery instructions" });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (order.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "You can only update your own orders" });
    }

    if (order.status === "Cancelled") {
      return res.status(400).json({ message: "Cannot update shipping of a cancelled order" });
    }

    if (order.status === "Shipped" || order.status === "Delivered") {
      return res.status(400).json({ message: "Cannot update shipping once order is Shipped or Delivered" });
    }

    if (!["Pending", "Processing"].includes(order.status)) {
      return res.status(400).json({ message: `Cannot update shipping while order is in ${order.status} status` });
    }

    order.customerName = customerName.trim();
    order.mobile = mobile.trim();
    order.address = address.trim();
    order.deliveryInstructions = typeof deliveryInstructions === "string" ? deliveryInstructions.trim().slice(0, 500) : "";
    
    await order.save();

    // Send notification email to admin about shipping details change
    const adminEmailHtml = getAdminShippingUpdateAlert(
      order._id.toString(),
      order.customerName,
      order.mobile,
      order.address,
      order.deliveryInstructions
    );
    for (const email of getAdminEmails()) {
      try {
        await sendEmail(email, `Order #${order._id.toString().slice(-6)} Shipping Details Updated`, adminEmailHtml);
      } catch (err) {
        console.error("Admin notification email failed:", err);
      }
    }

    res.json({ message: "Shipping details updated successfully", order: sanitizeOrderForCustomer(order) });
  } catch (err) {
    res.status(400).json({ message: "Unable to update shipping details" });
  }
});

module.exports = router;
