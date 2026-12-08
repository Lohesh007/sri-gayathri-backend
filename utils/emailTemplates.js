// src/utils/emailTemplates.js

const brandColorPrimary = "#5e0099"; // Royal Velvet Purple
const brandColorSecondary = "#D4AF37"; // Royal Gold
const textColorDark = "#2c004f";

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

const formatEstimateEmailText = (estimate) => {
  const rawLabel = typeof estimate?.label === "string" ? estimate.label.trim() : "";
  if (!rawLabel) return "";
  const zoneName = typeof estimate?.zoneName === "string" ? estimate.zoneName.trim() : "";
  const toTitle = (v) =>
    typeof v === "string"
      ? v.trim().toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())
      : "";
  const locationText = [toTitle(estimate?.district || ""), toTitle(estimate?.state || "")]
    .filter(Boolean)
    .join(", ");
  const details = [zoneName, locationText].filter(Boolean).join(" — ");
  return `${rawLabel}${details ? ` (${details})` : ""} — Estimate, not guaranteed`;
};


/**
 * Base HTML Template Wrapper
 */
const getBaseTemplate = (title, preheader, contentHtml) => {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${title}</title>
      <style>
        body {
          margin: 0;
          padding: 0;
          background-color: #f8f5fd;
          font-family: 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
          color: ${textColorDark};
          -webkit-font-smoothing: antialiased;
        }
        .wrapper {
          width: 100%;
          background-color: #f8f5fd;
          padding: 40px 10px;
          box-sizing: border-box;
        }
        .container {
          max-width: 600px;
          margin: 0 auto;
          background: #ffffff;
          border-radius: 16px;
          overflow: hidden;
          box-shadow: 0 4px 15px rgba(94, 0, 153, 0.05);
          border: 1px solid #f0e6ff;
        }
        .header {
          background: linear-gradient(135deg, ${brandColorPrimary}, #7a14c7);
          padding: 30px;
          text-align: center;
        }
        .header h1 {
          margin: 0;
          font-size: 24px;
          color: ${brandColorSecondary};
          font-weight: 800;
          letter-spacing: 0.5px;
          text-transform: uppercase;
        }
        .content {
          padding: 40px 30px;
          line-height: 1.6;
        }
        .content h2 {
          color: ${brandColorPrimary};
          font-size: 22px;
          margin-top: 0;
          font-weight: 700;
        }
        .content p {
          font-size: 16px;
          color: #444444;
          margin: 0 0 20px;
        }
        .divider {
          border: none;
          border-top: 1px solid #f0e6ff;
          margin: 25px 0;
        }
        .btn-container {
          text-align: center;
          margin: 30px 0;
        }
        .btn {
          display: inline-block;
          background: linear-gradient(135deg, #7a14c7, ${brandColorPrimary});
          color: #ffffff !important;
          padding: 12px 30px;
          border-radius: 30px;
          font-weight: 700;
          text-decoration: none;
          font-size: 16px;
          box-shadow: 0 4px 12px rgba(94, 0, 153, 0.2);
        }
        .footer {
          background: #faf7ff;
          padding: 24px 30px;
          text-align: center;
          font-size: 13px;
          color: #887799;
          border-top: 1px solid #f0e6ff;
        }
        .footer p {
          margin: 4px 0;
        }
        .footer a {
          color: ${brandColorPrimary};
          text-decoration: none;
          font-weight: 600;
        }
      </style>
    </head>
    <body>
      <div class="wrapper">
        <div class="container">
          <div class="header">
            <h1>Sri Gayathri Fancy & Religious</h1>
          </div>
          <div class="content">
            ${contentHtml}
          </div>
          <div class="footer">
            <p><b>Sri Gayathri Fancy & Religious Store</b></p>
            <p>No.02, Annai Shopping Centre (North), Beach Road, Velankanni, India</p>
            <p>Need support? Contact us on <a href="https://wa.me/919842004217">WhatsApp</a> or call +91 95975 80853</p>
            <p style="margin-top: 15px; font-size: 11px;">© 2026 Sri Gayathri Religious. All rights reserved.</p>
          </div>
        </div>
      </div>
    </body>
    </html>
  `;
};

/**
 * 1. Email Verification Template
 */
const getVerificationEmail = (username, verifyUrl) => {
  const content = `
    <h2>Welcome to Sri Gayathri, ${escapeHtml(username)}!</h2>
    <p>We are delighted to have you join our religious and devotional community. To complete your signup and activate your account, please click the secure link below to verify your email address:</p>
    <div class="btn-container">
      <a href="${verifyUrl}" class="btn" target="_blank">Verify Email Address</a>
    </div>
    <p>If the button doesn't work, copy and paste the link below into your web browser:</p>
    <p style="word-break: break-all; font-size: 14px;"><a href="${verifyUrl}" style="color: ${brandColorPrimary};">${verifyUrl}</a></p>
    <p>This verification link will expire in 1 hour.</p>
  `;
  return getBaseTemplate("Verify Your Email", "Complete your account registration", content);
};

/**
 * 2. Password Reset Template
 */
const getResetPasswordEmail = (resetUrl) => {
  const content = `
    <h2>Password Reset Request</h2>
    <p>We received a request to reset the password for your account. If you did not initiate this request, you can safely ignore this email.</p>
    <p>To set a new password, click the secure link below:</p>
    <div class="btn-container">
      <a href="${resetUrl}" class="btn" target="_blank">Reset Password</a>
    </div>
    <p>If the button doesn't work, copy and paste the link below into your web browser:</p>
    <p style="word-break: break-all; font-size: 14px;"><a href="${resetUrl}" style="color: ${brandColorPrimary};">${resetUrl}</a></p>
    <p>This secure reset link will expire in 15 minutes.</p>
  `;
  return getBaseTemplate("Reset Your Password", "Reset your account password", content);
};

/**
 * 3. Customer Order Receipt Template
 */
const getCustomerOrderReceipt = (username, orderId, address, mobile, productListHtml, totalAmount, deliveryInstructions, breakdown = {}) => {
  const hasBreakdown = typeof breakdown?.subtotal === "number" && Number.isFinite(breakdown.subtotal);
  const shippingVal = Number(breakdown?.shippingCharge || 0);
  const estimateLabel = formatEstimateEmailText(breakdown?.deliveryEstimate);

  const content = `
    <h2>Thank You for Your Order, ${escapeHtml(username)}!</h2>
    <p>We have successfully received your payment. Our store team is preparing your blessed items for shipping.</p>
    
    <div class="divider"></div>
    
    <h3 style="color: ${brandColorPrimary}; margin-bottom: 10px;">📋 Order Summary (#${orderId.slice(-6)})</h3>
    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
      <thead>
        <tr style="border-bottom: 2px solid #f0e6ff; text-align: left;">
          <th style="padding: 8px 0; font-size: 14px; color: #887799;">Item Description</th>
          <th style="padding: 8px 0; font-size: 14px; color: #887799; text-align: right;">Total</th>
        </tr>
      </thead>
      <tbody>
        ${productListHtml}
      </tbody>
    </table>

    <div style="background-color: #faf8ff; border: 1px solid #f0e6ff; border-radius: 12px; padding: 18px; margin-bottom: 25px;">
      <h4 style="margin: 0 0 8px; color: ${brandColorPrimary};">📍 Delivery Address</h4>
      <p style="margin: 0; font-size: 14.5px; color: #555;">${escapeHtml(address)}</p>
      <p style="margin: 5px 0 0; font-size: 14.5px; color: #555;"><b>Mobile:</b> ${escapeHtml(mobile)}</p>
      ${estimateLabel ? `<p style="margin: 6px 0 0; font-size: 14.5px; color: #2c004f;"><b>Estimated Delivery:</b> ${escapeHtml(estimateLabel)}</p>` : ""}
      ${deliveryInstructions ? `<p style="margin: 10px 0 0; font-size: 13.5px; color: #7a14c7; font-style: italic;"><b>Notes:</b> "${escapeHtml(deliveryInstructions)}"</p>` : ""}
    </div>

    ${hasBreakdown ? `
    <div style="text-align: right; margin-bottom: 8px; font-size: 14.5px; color: #555;">
      <div><b>Subtotal:</b> ₹${formatAmountInr(breakdown.subtotal)}</div>
      <div><b>Shipping:</b> ${shippingVal === 0 ? "Free (₹0)" : `₹${formatAmountInr(shippingVal)}`}</div>
    </div>` : ""}

    <h3 style="text-align: right; margin-top: 0; color: ${brandColorPrimary};">
      Amount Paid: <span style="color: ${brandColorSecondary}; font-weight: 800;">₹${totalAmount}</span>
    </h3>

    <div class="btn-container">
      <a href="https://sri-gayathri-fancy-religious.netlify.app/orders" class="btn" target="_blank">Track Your Order</a>
    </div>
  `;
  return getBaseTemplate(`Order Confirmation #${orderId.slice(-6)}`, "Thank you for your purchase", content);
};

/**
 * 4. Order Status Update Template
 */
const getOrderStatusUpdateEmail = (username, orderId, status) => {
  let statusBadgeColor = "#ffd86b";
  let statusText = "Pending";
  let extraIcon = "⏳";

  if (status === "Processing") {
    statusBadgeColor = "#e1ccff";
    statusText = "Processing";
    extraIcon = "⚙️";
  } else if (status === "Shipped") {
    statusBadgeColor = "#bbdefb";
    statusText = "Shipped";
    extraIcon = "🚚";
  } else if (status === "Delivered") {
    statusBadgeColor = "#c8e6c9";
    statusText = "Delivered";
    extraIcon = "✔";
  } else if (status === "Cancelled") {
    statusBadgeColor = "#ffcdd2";
    statusText = "Cancelled";
    extraIcon = "❌";
  }

  const content = `
    <h2>Order Update Notification</h2>
    <p>Dear ${escapeHtml(username)}, the dispatch status of your Order <b>#${orderId.slice(-6)}</b> has been updated:</p>
    
    <div style="text-align: center; margin: 30px 0;">
      <span style="background-color: ${statusBadgeColor}; padding: 12px 30px; border-radius: 50px; font-size: 18px; font-weight: 800; color: ${textColorDark}; box-shadow: 0 4px 10px rgba(0,0,0,0.04);">
        ${extraIcon} Status: ${statusText}
      </span>
    </div>

    <p>You can check delivery progress and tracking numbers on our customer portal:</p>
    <div class="btn-container">
      <a href="https://sri-gayathri-fancy-religious.netlify.app/orders" class="btn" target="_blank">View Order Details</a>
    </div>
  `;
  return getBaseTemplate(`Order #${orderId.slice(-6)} Status: ${escapeHtml(status)}`, "Your order status has changed", content);
};

/**
 * 5. Admin New Order Alert Template
 */
const getAdminNewOrderAlert = (orderId, customerName, mobile, address, productListHtml, totalAmount, deliveryInstructions, isWebhook = false, breakdown = {}) => {
  const hasBreakdown = typeof breakdown?.subtotal === "number" && Number.isFinite(breakdown.subtotal);
  const shippingVal = Number(breakdown?.shippingCharge || 0);
  const estimateLabel = formatEstimateEmailText(breakdown?.deliveryEstimate);

  const content = `
    <h2 style="color: #2e7d32;">📦 NEW ORDER RECEIVED ${isWebhook ? "(Webhook confirmed)" : ""}</h2>
    <p>A new purchase has been processed successfully through the storefront gateway. Details are provided below:</p>
    
    <div class="divider"></div>

    <h3 style="color: ${brandColorPrimary};">👤 Customer Info</h3>
    <table style="width: 100%; font-size: 15px; margin-bottom: 20px;">
      <tr>
        <td style="width: 130px; font-weight: 600; color: #887799; padding: 4px 0;">Name:</td>
        <td style="padding: 4px 0; color: #333;">${escapeHtml(customerName)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0;">Mobile Number:</td>
        <td style="padding: 4px 0; color: #333;">${escapeHtml(mobile)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0; vertical-align: top;">Delivery Address:</td>
        <td style="padding: 4px 0; color: #333; line-height: 1.4;">${escapeHtml(address)}</td>
      </tr>
      ${estimateLabel ? `
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0;">Estimated Delivery:</td>
        <td style="padding: 4px 0; color: #333;">${escapeHtml(estimateLabel)}</td>
      </tr>` : ""}
      ${deliveryInstructions ? `
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0; vertical-align: top;">Instructions:</td>
        <td style="padding: 4px 0; color: #d32f2f; font-weight: 600;">"${escapeHtml(deliveryInstructions)}"</td>
      </tr>` : ""}
    </table>

    <div class="divider"></div>

    <h3 style="color: ${brandColorPrimary};">🛍 Items to Pack</h3>
    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
      <thead>
        <tr style="border-bottom: 2px solid #f0e6ff; text-align: left;">
          <th style="padding: 8px 0; font-size: 14px; color: #887799;">Product Description</th>
          <th style="padding: 8px 0; font-size: 14px; color: #887799; text-align: right;">Total</th>
        </tr>
      </thead>
      <tbody>
        ${productListHtml}
      </tbody>
    </table>

    ${hasBreakdown ? `
    <div style="text-align: right; margin-bottom: 8px; font-size: 14px; color: #555;">
      <div><b>Subtotal:</b> ₹${formatAmountInr(breakdown.subtotal)}</div>
      <div><b>Shipping:</b> ${shippingVal === 0 ? "Free (₹0)" : `₹${formatAmountInr(shippingVal)}`}</div>
    </div>` : ""}

    <h3 style="text-align: right; color: ${brandColorPrimary};">
      Total Value: <span style="color: #2e7d32; font-weight: 800;">₹${totalAmount}</span>
    </h3>

    <div class="btn-container">
      <a href="https://sri-gayathri-fancy-religious.netlify.app/admin/orders" class="btn" style="background: #2e7d32;" target="_blank">Manage Admin Orders</a>
    </div>
  `;
  return getBaseTemplate(`New Order Alert #${orderId.slice(-6)}`, "New purchase alert", content);
};

/**
 * 6. Admin Shipping Details Updated Template
 */
const getAdminShippingUpdateAlert = (orderId, customerName, mobile, address, deliveryInstructions) => {
  const content = `
    <h2 style="color: #c62828;">⚠️ SHIPPING DETAILS UPDATED BY CUSTOMER</h2>
    <p>A customer has modified their delivery details for a pending order. Please update the shipping label before dispatching:</p>
    
    <div class="divider"></div>

    <h3 style="color: ${brandColorPrimary};">📋 Modified Details (Order #${orderId.slice(-6)})</h3>
    <table style="width: 100%; font-size: 15px; margin-bottom: 20px;">
      <tr>
        <td style="width: 130px; font-weight: 600; color: #887799; padding: 4px 0;">Customer Name:</td>
        <td style="padding: 4px 0; color: #333;">${escapeHtml(customerName)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0;">New Mobile:</td>
        <td style="padding: 4px 0; color: #333;">${escapeHtml(mobile)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0; vertical-align: top;">New Address:</td>
        <td style="padding: 4px 0; color: #333; line-height: 1.4; font-weight: 700;">${escapeHtml(address)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0; vertical-align: top;">New Instructions:</td>
        <td style="padding: 4px 0; color: #d32f2f; font-style: italic;">"${escapeHtml(deliveryInstructions || "None")}"</td>
      </tr>
    </table>

    <div class="btn-container">
      <a href="https://sri-gayathri-fancy-religious.netlify.app/admin/orders" class="btn" style="background: #c62828;" target="_blank">Manage Admin Orders</a>
    </div>
  `;
  return getBaseTemplate(`Shipping Updated #${orderId.slice(-6)}`, "Shipping address modified", content);
};

/**
 * 7. Admin Order Cancelled Alert Template
 */
const getAdminOrderCancelledAlert = (orderId, customerName, totalAmount) => {
  const content = `
    <h2 style="color: #c62828;">❌ ORDER CANCELLED BY CUSTOMER</h2>
    <p>A customer has cancelled their order before dispatch. The items have been returned to stock inventory automatically.</p>
    
    <div class="divider"></div>

    <h3 style="color: ${brandColorPrimary};">📋 Cancellation Details</h3>
    <table style="width: 100%; font-size: 15px; margin-bottom: 20px;">
      <tr>
        <td style="width: 130px; font-weight: 600; color: #887799; padding: 4px 0;">Order ID:</td>
        <td style="padding: 4px 0; color: #333; font-weight: bold;">#${orderId.slice(-6)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0;">Customer Name:</td>
        <td style="padding: 4px 0; color: #333;">${escapeHtml(customerName)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0;">Refund Amount:</td>
        <td style="padding: 4px 0; color: #333; font-weight: bold; color: #c62828;">₹${totalAmount}</td>
      </tr>
    </table>

    <div class="btn-container">
      <a href="https://sri-gayathri-fancy-religious.netlify.app/admin/orders" class="btn" style="background: #c62828;" target="_blank">View Cancelled Order</a>
    </div>
  `;
  return getBaseTemplate(`Order Cancelled #${orderId.slice(-6)}`, "Customer order cancellation notification", content);
};

/**
 * 8. Admin Payment / Stock Reconciliation Alert Template
 */
const getAdminReconciliationAlert = (orderId, customerName, mobile, totalAmount, issueType, paymentId, details) => {
  const content = `
    <h2 style="color: #c62828;">URGENT: PAYMENT RECONCILIATION REQUIRED (${escapeHtml(issueType)})</h2>
    <p>A payment was received from Razorpay, but automated fulfillment encountered an issue. Please review and process fulfillment or a manual refund promptly.</p>
    <div class="divider"></div>
    <table style="width: 100%; font-size: 15px; margin-bottom: 20px;">
      <tr>
        <td style="width: 150px; font-weight: 600; color: #887799; padding: 4px 0;">Order ID:</td>
        <td style="padding: 4px 0; color: #333; font-weight: bold;">${escapeHtml(orderId)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0;">Status:</td>
        <td style="padding: 4px 0; color: #c62828; font-weight: bold;">${escapeHtml(issueType)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0;">Razorpay Payment:</td>
        <td style="padding: 4px 0; color: #333;">${escapeHtml(paymentId || "N/A")}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0;">Customer:</td>
        <td style="padding: 4px 0; color: #333;">${escapeHtml(customerName)} (${escapeHtml(mobile)})</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0;">Expected Amount:</td>
        <td style="padding: 4px 0; color: #333; font-weight: bold;">₹${escapeHtml(totalAmount)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 4px 0; vertical-align: top;">Details:</td>
        <td style="padding: 4px 0; color: #333;">${escapeHtml(details || "Requires manual verification")}</td>
      </tr>
    </table>
    <div class="btn-container">
      <a href="https://www.srigayathrireligious.com/admin/orders" class="btn" style="background: #c62828;" target="_blank">Open Admin Orders</a>
    </div>
  `;
  return getBaseTemplate(`Reconciliation Alert #${String(orderId).slice(-6)}`, "Manual payment/stock review required", content);
};

const formatAmountInr = (amount) => {
  const num = Number(amount);
  if (!Number.isFinite(num)) return "0";
  return Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.00$/, "");
};

const formatEmailDate = (dateValue) => {
  const d = dateValue ? new Date(dateValue) : new Date();
  if (Number.isNaN(d.getTime())) return "N/A";
  try {
    return d.toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }) + " IST";
  } catch {
    return d.toISOString();
  }
};

const getStoreFrontendUrl = () => {
  const raw = typeof process.env.FRONTEND_URL === "string" ? process.env.FRONTEND_URL.trim() : "";
  return raw && /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, "") : "https://www.srigayathrireligious.com";
};

/**
 * 9. Customer Refund Initiated Email Template
 */
const getRefundInitiatedEmail = ({
  customerName = "Customer",
  orderId = "",
  refundId = "",
  paymentId = "",
  refundAmount = 0,
  orderTotalAmount = 0,
  initiatedAt = new Date(),
  isPartial = false,
} = {}) => {
  const safeOrderId = String(orderId);
  const shortOrderId = safeOrderId.slice(-6);
  const amountText = `₹${formatAmountInr(refundAmount)}`;
  const totalText = orderTotalAmount ? `₹${formatAmountInr(orderTotalAmount)}` : "";
  const frontendUrl = getStoreFrontendUrl();

  const content = `
    <h2>Refund Initiated – Order #${escapeHtml(shortOrderId)}</h2>
    <p>Hello ${escapeHtml(customerName)},</p>
    <p>Your refund for order <b>#${escapeHtml(shortOrderId)}</b> has been successfully initiated.</p>

    <div class="divider"></div>

    <div style="text-align: center; margin: 20px 0 25px;">
      <span style="background-color: #fff3cd; border: 1px solid ${brandColorSecondary}; padding: 10px 24px; border-radius: 50px; font-size: 15px; font-weight: 800; color: #7a5200; display: inline-block;">
        Refund Status: Processing (Initiated)
      </span>
    </div>

    <div style="background-color: #faf8ff; border: 1px solid #e6d6ff; border-radius: 12px; padding: 18px; margin-bottom: 24px;">
      <table style="width: 100%; border-collapse: collapse; font-size: 14.5px;">
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600; width: 42%;">Order ID:</td>
          <td style="padding: 7px 0; color: #2c004f; font-weight: 700;">#${escapeHtml(shortOrderId)} <span style="font-weight: 400; font-size: 12px; color: #777;">(${escapeHtml(safeOrderId)})</span></td>
        </tr>
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600;">Razorpay Refund ID:</td>
          <td style="padding: 7px 0; color: #2c004f; font-weight: 700;">${escapeHtml(refundId)}</td>
        </tr>
        ${paymentId ? `
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600;">Payment Reference:</td>
          <td style="padding: 7px 0; color: #2c004f; font-weight: 600;">${escapeHtml(paymentId)}</td>
        </tr>` : ""}
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600;">Refunded Amount:</td>
          <td style="padding: 7px 0; color: ${brandColorPrimary}; font-weight: 800;">
            ${escapeHtml(amountText)}${isPartial && totalText ? ` <span style="font-size: 12.5px; font-weight: 500; color: #666;">(Partial refund for ${escapeHtml(totalText)} order)</span>` : ""}
          </td>
        </tr>
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600;">Initiation Date:</td>
          <td style="padding: 7px 0; color: #333;">${escapeHtml(formatEmailDate(initiatedAt))}</td>
        </tr>
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600;">Refund Status:</td>
          <td style="padding: 7px 0; color: #7a5200; font-weight: 700;">Processing</td>
        </tr>
      </table>
    </div>

    <div style="background-color: #fffdf5; border-left: 4px solid ${brandColorSecondary}; padding: 14px 16px; border-radius: 6px; margin-bottom: 22px;">
      <p style="margin: 0; font-size: 14.5px; color: #444;">
        The amount is expected to be credited to your original payment method within <b>5–7 working days</b>. The actual time may vary depending on your bank or payment provider.
      </p>
    </div>

    <p style="font-size: 14.5px; color: #555;">Thank you for shopping with Sri Gayathri Religious.</p>

    <div style="background-color: #faf7ff; border: 1px solid #f0e6ff; border-radius: 10px; padding: 14px 16px; margin-bottom: 24px; font-size: 14px; color: #555;">
      <b>Customer Support:</b><br>
      Email: <a href="mailto:loheshwaran311@gmail.com" style="color: ${brandColorPrimary}; font-weight: 600;">loheshwaran311@gmail.com</a><br>
      WhatsApp: <a href="https://wa.me/919842004217" style="color: ${brandColorPrimary}; font-weight: 600;">+91 98420 04217</a> | Phone: +91 95975 80853
    </div>

    <div class="btn-container">
      <a href="${frontendUrl}/orders" class="btn" target="_blank">View Order &amp; Refund Status</a>
    </div>
  `;
  return getBaseTemplate(
    `Refund Initiated – Order #${shortOrderId}`,
    `Your refund ${amountText} for Order #${shortOrderId} has been initiated`,
    content
  );
};

/**
 * 10. Customer Refund Processed Email Template
 */
const getRefundProcessedEmail = ({
  customerName = "Customer",
  orderId = "",
  refundId = "",
  refundAmount = 0,
  orderTotalAmount = 0,
  processedAt = new Date(),
  isPartial = false,
} = {}) => {
  const safeOrderId = String(orderId);
  const shortOrderId = safeOrderId.slice(-6);
  const amountText = `₹${formatAmountInr(refundAmount)}`;
  const totalText = orderTotalAmount ? `₹${formatAmountInr(orderTotalAmount)}` : "";
  const frontendUrl = getStoreFrontendUrl();

  const content = `
    <h2 style="color: #2e7d32;">Your Refund Has Been Processed</h2>
    <p>Dear ${escapeHtml(customerName)}, Razorpay has confirmed that your refund has been successfully processed. Please keep these details for your records:</p>

    <div class="divider"></div>

    <div style="text-align: center; margin: 20px 0 25px;">
      <span style="background-color: #e8f5e9; border: 1px solid #66bb6a; padding: 10px 24px; border-radius: 50px; font-size: 15px; font-weight: 800; color: #1b5e20; display: inline-block;">
        Refund Status: Processed
      </span>
    </div>

    <div style="background-color: #faf8ff; border: 1px solid #e6d6ff; border-radius: 12px; padding: 18px; margin-bottom: 24px;">
      <table style="width: 100%; border-collapse: collapse; font-size: 14.5px;">
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600; width: 42%;">Order ID:</td>
          <td style="padding: 7px 0; color: #2c004f; font-weight: 700;">#${escapeHtml(shortOrderId)} <span style="font-weight: 400; font-size: 12px; color: #777;">(${escapeHtml(safeOrderId)})</span></td>
        </tr>
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600;">Refund ID:</td>
          <td style="padding: 7px 0; color: #2c004f; font-weight: 700;">${escapeHtml(refundId)}</td>
        </tr>
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600;">Refund Amount:</td>
          <td style="padding: 7px 0; color: #1b5e20; font-weight: 800;">
            ${escapeHtml(amountText)}${isPartial && totalText ? ` <span style="font-size: 12.5px; font-weight: 500; color: #666;">(Partial refund for ${escapeHtml(totalText)} order)</span>` : ""}
          </td>
        </tr>
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600;">Refund Status:</td>
          <td style="padding: 7px 0; color: #1b5e20; font-weight: 700;">Processed</td>
        </tr>
        <tr>
          <td style="padding: 7px 0; color: #887799; font-weight: 600;">Date of Processing:</td>
          <td style="padding: 7px 0; color: #333;">${escapeHtml(formatEmailDate(processedAt))}</td>
        </tr>
      </table>
    </div>

    <div style="background-color: #fffdf5; border-left: 4px solid ${brandColorSecondary}; padding: 14px 16px; border-radius: 6px; margin-bottom: 22px;">
      <p style="margin: 0; font-size: 14.5px; color: #444;">
        <b>Important Bank Settlement Note:</b> While Razorpay has completed the refund transfer, your bank or card issuer may take additional time to credit the amount and reflect it in your original payment method statement.
      </p>
    </div>

    <div style="background-color: #faf7ff; border: 1px solid #f0e6ff; border-radius: 10px; padding: 14px 16px; margin-bottom: 24px; font-size: 14px; color: #555;">
      <b>Customer Support:</b><br>
      Email: <a href="mailto:loheshwaran311@gmail.com" style="color: ${brandColorPrimary}; font-weight: 600;">loheshwaran311@gmail.com</a><br>
      WhatsApp: <a href="https://wa.me/919842004217" style="color: ${brandColorPrimary}; font-weight: 600;">+91 98420 04217</a> | Phone: +91 95975 80853
    </div>

    <div class="btn-container">
      <a href="${frontendUrl}/orders" class="btn" target="_blank">View Order History</a>
    </div>
  `;
  return getBaseTemplate(
    "Your Refund Has Been Processed – Sri Gayathri Religious",
    `Your refund of ${amountText} for Order #${shortOrderId} is processed`,
    content
  );
};

/**
 * 11. Admin Refund Failed Alert Template (Never sent to customer)
 */
const getAdminRefundFailedAlert = ({
  orderId = "",
  customerName = "Customer",
  refundId = "",
  paymentId = "",
  refundAmount = 0,
  orderTotalAmount = 0,
  failedAt = new Date(),
  failureReason = "",
  isPartial = false,
} = {}) => {
  const safeOrderId = String(orderId);
  const shortOrderId = safeOrderId.slice(-6);
  const amountText = `₹${formatAmountInr(refundAmount)}`;
  const totalText = orderTotalAmount ? `₹${formatAmountInr(orderTotalAmount)}` : "";
  const frontendUrl = getStoreFrontendUrl();

  const content = `
    <h2 style="color: #c62828;">URGENT: RAZORPAY REFUND FAILED — MANUAL ATTENTION REQUIRED</h2>
    <p>Razorpay reported that a refund attempt failed. The customer has NOT been told the money was refunded. Please review this order in Razorpay Dashboard and Admin Orders promptly.</p>

    <div class="divider"></div>

    <table style="width: 100%; font-size: 14.5px; margin-bottom: 20px; border-collapse: collapse;">
      <tr>
        <td style="width: 165px; font-weight: 600; color: #887799; padding: 6px 0;">Order ID:</td>
        <td style="padding: 6px 0; color: #333; font-weight: bold;">#${escapeHtml(shortOrderId)} (${escapeHtml(safeOrderId)})</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 6px 0;">Razorpay Refund ID:</td>
        <td style="padding: 6px 0; color: #333; font-weight: bold;">${escapeHtml(refundId)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 6px 0;">Razorpay Payment ID:</td>
        <td style="padding: 6px 0; color: #333;">${escapeHtml(paymentId || "N/A")}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 6px 0;">Customer Name:</td>
        <td style="padding: 6px 0; color: #333;">${escapeHtml(customerName)}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 6px 0;">Refund Amount:</td>
        <td style="padding: 6px 0; color: #c62828; font-weight: bold;">${escapeHtml(amountText)}${isPartial && totalText ? ` (Partial for ${escapeHtml(totalText)} order)` : ""}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 6px 0;">Failure Date:</td>
        <td style="padding: 6px 0; color: #333;">${escapeHtml(formatEmailDate(failedAt))}</td>
      </tr>
      <tr>
        <td style="font-weight: 600; color: #887799; padding: 6px 0; vertical-align: top;">Failure Details:</td>
        <td style="padding: 6px 0; color: #c62828; font-weight: 600;">${escapeHtml(failureReason || "Razorpay did not supply an error description; check Razorpay Dashboard")}</td>
      </tr>
    </table>

    <div class="btn-container">
      <a href="${frontendUrl}/admin/orders" class="btn" style="background: #c62828;" target="_blank">Open Admin Orders Dashboard</a>
    </div>
  `;
  return getBaseTemplate(
    `Refund Failed Alert #${shortOrderId}`,
    "Manual attention required for failed Razorpay refund",
    content
  );
};

module.exports = {
  getVerificationEmail,
  getResetPasswordEmail,
  getCustomerOrderReceipt,
  getOrderStatusUpdateEmail,
  getAdminNewOrderAlert,
  getAdminShippingUpdateAlert,
  getAdminOrderCancelledAlert,
  getAdminReconciliationAlert,
  getRefundInitiatedEmail,
  getRefundProcessedEmail,
  getAdminRefundFailedAlert,
};
