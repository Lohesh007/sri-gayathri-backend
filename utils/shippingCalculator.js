const SHIPPING_THRESHOLD_INR = 1000;
const STANDARD_SHIPPING_CHARGE_INR = 50;

const toPaise = (amountInr) => {
  const numeric = Number(amountInr);
  if (!Number.isFinite(numeric)) return 0;
  return Math.round(numeric * 100);
};

const paiseToInr = (paise) => {
  const numeric = Number(paise);
  if (!Number.isFinite(numeric)) return 0;
  return Number((numeric / 100).toFixed(2));
};

/**
 * Calculates shipping fee using the store rule:
 * - Eligible merchandise subtotal (after discounts, before shipping) < ₹1,000 => ₹50
 * - Eligible merchandise subtotal >= ₹1,000 => ₹0 (free shipping)
 */
const calculateShippingCharge = (subtotalInr) => {
  const subtotalPaise = toPaise(subtotalInr);
  if (subtotalPaise <= 0) return 0;
  return subtotalPaise < toPaise(SHIPPING_THRESHOLD_INR) ? STANDARD_SHIPPING_CHARGE_INR : 0;
};

/**
 * Computes merchandise subtotal, shipping charge, and final payable total in INR
 * using integer-paise arithmetic to avoid floating-point drift.
 */
const calculateOrderPricing = (items = [], { discountInr = 0 } = {}) => {
  const list = Array.isArray(items) ? items : [];
  let rawSubtotalPaise = 0;

  for (const item of list) {
    const unitPricePaise = toPaise(item?.price);
    const qty = Number(item?.quantity);
    if (unitPricePaise > 0 && Number.isInteger(qty) && qty > 0) {
      rawSubtotalPaise += unitPricePaise * qty;
    }
  }

  const discountPaise = Math.max(0, toPaise(discountInr));
  const netSubtotalPaise = Math.max(0, rawSubtotalPaise - discountPaise);
  const subtotal = paiseToInr(netSubtotalPaise);
  const shippingCharge = calculateShippingCharge(subtotal);
  const totalAmount = paiseToInr(netSubtotalPaise + toPaise(shippingCharge));

  return {
    subtotal,
    shippingCharge,
    totalAmount,
    freeShippingThreshold: SHIPPING_THRESHOLD_INR,
  };
};

module.exports = {
  SHIPPING_THRESHOLD_INR,
  STANDARD_SHIPPING_CHARGE_INR,
  toPaise,
  paiseToInr,
  calculateShippingCharge,
  calculateOrderPricing,
};
