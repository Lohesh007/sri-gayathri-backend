const axios = require("axios");

const STORE_DISPATCH_LOCATION = Object.freeze({
  name: "Velankanni, Nagapattinam, Tamil Nadu, India",
  pincode: "611111",
  lat: 10.6819,
  lng: 79.8437,
});

const DISTANCE_THRESHOLD_KM = 1000;
const DELIVERY_PROVIDER_TIMEOUT_MS = 8000;
const DISTANCE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_DISTANCE_CACHE_ENTRIES = 500;

let customDistanceProvider = null;
const distanceCache = new Map();

const clearDistanceCache = () => {
  distanceCache.clear();
};

const getCachedDistanceKm = (pincode) => {
  const entry = distanceCache.get(pincode);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > DISTANCE_CACHE_TTL_MS) {
    distanceCache.delete(pincode);
    return null;
  }
  return entry.distanceKm;
};

const setCachedDistanceKm = (pincode, distanceKm) => {
  if (!pincode || typeof distanceKm !== "number" || !Number.isFinite(distanceKm)) return;
  if (distanceCache.size >= MAX_DISTANCE_CACHE_ENTRIES) {
    const oldestKey = distanceCache.keys().next().value;
    if (oldestKey) distanceCache.delete(oldestKey);
  }
  distanceCache.set(pincode, { distanceKm, cachedAt: Date.now() });
};

/**
 * Registers an optional distance lookup provider for testing or custom routing adapters.
 * Pass null to restore default environment-driven resolution.
 */
const setDistanceProvider = (providerFn) => {
  customDistanceProvider = typeof providerFn === "function" ? providerFn : null;
  clearDistanceCache();
};

const normalizeIndianPincode = (raw) => {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  return String(raw).trim();
};

const isValidIndianPincode = (raw) => /^[1-9]\d{5}$/.test(normalizeIndianPincode(raw));

const extractIndianPincode = (text) => {
  if (typeof text !== "string") return "";
  const matches = text.match(/\b([1-9]\d{5})\b/g);
  return matches && matches.length > 0 ? matches[matches.length - 1] : "";
};

/**
 * Maps verified route distance in kilometers from Velankanni to the store's delivery band:
 * - Distance < 1,000 km  => 5–10 days
 * - Distance >= 1,000 km => 10–12 days
 */
const getDeliveryBandForDistanceKm = (distanceKm) => {
  if (typeof distanceKm !== "number" || !Number.isFinite(distanceKm) || distanceKm < 0) {
    return null;
  }

  if (distanceKm < DISTANCE_THRESHOLD_KM) {
    return {
      band: "within_1000km",
      label: "5–10 days",
      minDays: 5,
      maxDays: 10,
      thresholdKm: DISTANCE_THRESHOLD_KM,
    };
  }

  return {
    band: "1000km_and_above",
    label: "10–12 days",
    minDays: 10,
    maxDays: 12,
    thresholdKm: DISTANCE_THRESHOLD_KM,
  };
};

const buildUnavailableResult = ({ pincode = "", reason = "UNAVAILABLE", message } = {}) => ({
  available: false,
  status: "unavailable",
  reason,
  pincode,
  origin: STORE_DISPATCH_LOCATION.name,
  distanceKm: null,
  band: null,
  label: null,
  minDays: null,
  maxDays: null,
  message:
    message ||
    "Live distance calculation from Velankanni is currently unavailable for this address (typical delivery: 5–10 days within 1,000 km; 10–12 days for 1,000 km+). You may still proceed with your order.",
});

const queryGoogleDistanceMatrixKm = async ({ pincode, address }) => {
  const apiKey = typeof process.env.GOOGLE_MAPS_API_KEY === "string"
    ? process.env.GOOGLE_MAPS_API_KEY.trim()
    : "";
  if (!apiKey) {
    return { reason: "PROVIDER_NOT_CONFIGURED" };
  }

  const destinationQuery = address && address.trim()
    ? `${address.trim()}, ${pincode}, India`
    : `${pincode}, India`;

  const response = await axios.get("https://maps.googleapis.com/maps/api/distancematrix/json", {
    params: {
      origins: `${STORE_DISPATCH_LOCATION.pincode}, ${STORE_DISPATCH_LOCATION.name}`,
      destinations: destinationQuery,
      units: "metric",
      region: "in",
      key: apiKey,
    },
    timeout: DELIVERY_PROVIDER_TIMEOUT_MS,
  });

  const data = response?.data;
  const element = data?.rows?.[0]?.elements?.[0];
  if (!data || data.status !== "OK" || !element) {
    return { reason: "UNAVAILABLE" };
  }
  if (element.status === "ZERO_RESULTS" || element.status === "NOT_FOUND") {
    return { reason: "UNSUPPORTED_DESTINATION" };
  }
  if (element.status !== "OK" || !Number.isFinite(Number(element?.distance?.value))) {
    return { reason: "UNAVAILABLE" };
  }

  const distanceKm = Number((Number(element.distance.value) / 1000).toFixed(1));
  return { distanceKm };
};

/**
 * Estimates delivery timeframe from Velankanni using a configured routing/serviceability provider.
 * Never fabricates distance from PIN code digits when no verified provider is configured.
 */
const estimateDeliveryFromVelankanni = async ({ pincode, address } = {}) => {
  const cleanPincode = normalizeIndianPincode(pincode) || extractIndianPincode(address);

  if (!isValidIndianPincode(cleanPincode)) {
    return buildUnavailableResult({
      pincode: cleanPincode,
      reason: "INVALID_PINCODE",
      message: "Please provide a valid 6-digit Indian PIN code to check your delivery estimate.",
    });
  }

  try {
    let resolvedDistanceKm = getCachedDistanceKm(cleanPincode);
    if (resolvedDistanceKm === null) {
      const providerResult = customDistanceProvider
        ? await customDistanceProvider({ pincode: cleanPincode, address, origin: STORE_DISPATCH_LOCATION })
        : await queryGoogleDistanceMatrixKm({ pincode: cleanPincode, address });

      if (!providerResult || typeof providerResult.distanceKm !== "number") {
        const reason = providerResult?.reason || "PROVIDER_NOT_CONFIGURED";
        const message =
          reason === "UNSUPPORTED_DESTINATION"
            ? `We could not verify route distance for PIN code ${cleanPincode}. Standard timeframe (5–10 days within 1,000 km; 10–12 days at 1,000 km+) applies upon dispatch from Velankanni.`
            : reason === "PROVIDER_NOT_CONFIGURED"
              ? "Automatic distance lookup is not configured yet (5–10 days within 1,000 km; 10–12 days for 1,000 km+ from Velankanni). You may proceed with your order."
              : undefined;
        return buildUnavailableResult({ pincode: cleanPincode, reason, message });
      }
      resolvedDistanceKm = providerResult.distanceKm;
      setCachedDistanceKm(cleanPincode, resolvedDistanceKm);
    }

    const bandInfo = getDeliveryBandForDistanceKm(resolvedDistanceKm);
    if (!bandInfo) {
      return buildUnavailableResult({ pincode: cleanPincode, reason: "UNAVAILABLE" });
    }

    return {
      available: true,
      status: "calculated",
      reason: null,
      pincode: cleanPincode,
      origin: STORE_DISPATCH_LOCATION.name,
      distanceKm: resolvedDistanceKm,
      band: bandInfo.band,
      label: bandInfo.label,
      minDays: bandInfo.minDays,
      maxDays: bandInfo.maxDays,
      message: `Estimated delivery from Velankanni (${resolvedDistanceKm} km): ${bandInfo.label}.`,
    };
  } catch (err) {
    console.error("Delivery distance lookup error:", err?.message || err);
    return buildUnavailableResult({
      pincode: cleanPincode,
      reason: "UNAVAILABLE",
    });
  }
};

module.exports = {
  STORE_DISPATCH_LOCATION,
  DISTANCE_THRESHOLD_KM,
  clearDistanceCache,
  setDistanceProvider,
  normalizeIndianPincode,
  isValidIndianPincode,
  extractIndianPincode,
  getDeliveryBandForDistanceKm,
  estimateDeliveryFromVelankanni,
};
