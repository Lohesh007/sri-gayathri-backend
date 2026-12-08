const { getIndiaPincode } = require("india-pincode");

const STORE_DISPATCH_LOCATION = Object.freeze({
  name: "Velankanni, Nagapattinam, Tamil Nadu, India",
  district: "NAGAPATTINAM",
  state: "TAMIL NADU",
  pincode: "611111",
});

const ESTIMATED_DELIVERY_DISCLAIMER =
  "Estimated delivery times from Velankanni (PIN 611111) are approximate and not guaranteed dates.";

const DELIVERY_ZONES = Object.freeze({
  nagapattinam_nearby: Object.freeze({
    zone: "nagapattinam_nearby",
    zoneName: "Nagapattinam & Nearby Districts",
    label: "3–5 days",
    minDays: 3,
    maxDays: 5,
    description: "Nagapattinam, Mayiladuthurai, Thiruvarur, Thanjavur, Cuddalore, and Karaikal.",
  }),
  tamil_nadu: Object.freeze({
    zone: "tamil_nadu",
    zoneName: "Rest of Tamil Nadu",
    label: "5–7 days",
    minDays: 5,
    maxDays: 7,
    description: "All other districts across Tamil Nadu.",
  }),
  nearby_states: Object.freeze({
    zone: "nearby_states",
    zoneName: "Nearby States",
    label: "6–8 days",
    minDays: 6,
    maxDays: 8,
    description: "Kerala, Karnataka, Andhra Pradesh, Telangana, and Puducherry (excluding Karaikal).",
  }),
  other_states: Object.freeze({
    zone: "other_states",
    zoneName: "Other Indian States",
    label: "8–12 days",
    minDays: 8,
    maxDays: 12,
    description: "Most mainland Indian states and union territories.",
  }),
  remote: Object.freeze({
    zone: "remote",
    zoneName: "Remote Locations",
    label: "11–15 days",
    minDays: 11,
    maxDays: 15,
    description: "Island territories, Himalayan regions, and North-Eastern states.",
  }),
});

const NEARBY_TAMIL_NADU_DISTRICTS = new Set([
  "NAGAPATTINAM",
  "MAYILADUTHURAI",
  "THIRUVARUR",
  "THANJAVUR",
  "CUDDALORE",
]);

const NEARBY_PUDUCHERRY_DISTRICTS = new Set(["KARAIKAL"]);

const NEARBY_STATES = new Set([
  "KERALA",
  "KARNATAKA",
  "ANDHRA PRADESH",
  "TELANGANA",
  "PUDUCHERRY",
]);

const REMOTE_STATES = new Set([
  "ANDAMAN AND NICOBAR ISLANDS",
  "LAKSHADWEEP",
  "LADAKH",
  "JAMMU AND KASHMIR",
  "ARUNACHAL PRADESH",
  "ASSAM",
  "MANIPUR",
  "MEGHALAYA",
  "MIZORAM",
  "NAGALAND",
  "SIKKIM",
  "TRIPURA",
]);

const ALL_INDIAN_STATES = Object.freeze([
  "ANDAMAN AND NICOBAR ISLANDS",
  "ANDHRA PRADESH",
  "ARUNACHAL PRADESH",
  "ASSAM",
  "BIHAR",
  "CHANDIGARH",
  "CHHATTISGARH",
  "DELHI",
  "GOA",
  "GUJARAT",
  "HARYANA",
  "HIMACHAL PRADESH",
  "JAMMU AND KASHMIR",
  "JHARKHAND",
  "KARNATAKA",
  "KERALA",
  "LADAKH",
  "LAKSHADWEEP",
  "MADHYA PRADESH",
  "MAHARASHTRA",
  "MANIPUR",
  "MEGHALAYA",
  "MIZORAM",
  "NAGALAND",
  "ODISHA",
  "PUDUCHERRY",
  "PUNJAB",
  "RAJASTHAN",
  "SIKKIM",
  "TAMIL NADU",
  "TELANGANA",
  "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
  "TRIPURA",
  "UTTAR PRADESH",
  "UTTARAKHAND",
  "WEST BENGAL",
]);

const CANONICAL_STATE_SET = new Set(ALL_INDIAN_STATES);

const STATE_ALIASES = Object.freeze({
  PONDICHERRY: "PUDUCHERRY",
  ORISSA: "ODISHA",
  UTTARANCHAL: "UTTARAKHAND",
  TELENGANA: "TELANGANA",
  "TAMILNADU": "TAMIL NADU",
  "NCT OF DELHI": "DELHI",
  "NEW DELHI": "DELHI",
  "DELHI NCR": "DELHI",
  "JAMMU & KASHMIR": "JAMMU AND KASHMIR",
  "J & K": "JAMMU AND KASHMIR",
  "J&K": "JAMMU AND KASHMIR",
  "ANDAMAN & NICOBAR": "ANDAMAN AND NICOBAR ISLANDS",
  "ANDAMAN & NICOBAR ISLANDS": "ANDAMAN AND NICOBAR ISLANDS",
  "ANDAMAN AND NICOBAR": "ANDAMAN AND NICOBAR ISLANDS",
  "DADRA AND NAGAR HAVELI": "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
  "DADRA & NAGAR HAVELI": "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
  "DAMAN AND DIU": "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
  "DAMAN & DIU": "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
  "DADRA AND NAGAR HAVELI AND DAMAN AND DIU": "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
  "DADRA & NAGAR HAVELI AND DAMAN & DIU": "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
  "THE DADRA & NAGAR HAVELI AND DAMAN & DIU": "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
});

// Targets are strictly mapped to districts present in india-pincode's authoritative dataset
const DISTRICT_ALIASES = Object.freeze({
  TIRUVARUR: "THIRUVARUR",
  TANJORE: "THANJAVUR",
  TIRUCHIRAPALLI: "TIRUCHIRAPPALLI",
  TRICHY: "TIRUCHIRAPPALLI",
  KANYAKUMARI: "KANNIYAKUMARI",
  TUTICORIN: "THOOTHUKUDI",
  THOOTHUKUDI: "THOOTHUKUDI",
  VILUPPURAM: "VILLUPURAM",
  SIVAGANGAI: "SIVAGANGA",
  TIRUPUR: "TIRUPPUR",
  NILGIRIS: "THE NILGIRIS",
  OOTY: "THE NILGIRIS",
  PONDICHERRY: "PUDUCHERRY",
  PONDY: "PUDUCHERRY",
  BANGALORE: "BENGALURU URBAN",
  BENGALURU: "BENGALURU URBAN",
  "BANGALORE URBAN": "BENGALURU URBAN",
  "BANGALORE RURAL": "BENGALURU RURAL",
  MYSORE: "MYSURU",
  BELGAUM: "BELAGAVI",
  GULBARGA: "KALABURAGI",
  SHIMOGA: "SHIVAMOGGA",
  TUMKUR: "TUMAKURU",
  COCHIN: "ERNAKULAM",
  KOCHI: "ERNAKULAM",
  TRIVANDRUM: "THIRUVANANTHAPURAM",
  CALICUT: "KOZHIKODE",
  ALLEPPEY: "ALAPPUZHA",
  QUILON: "KOLLAM",
  TRICHUR: "THRISSUR",
  VIJAYAWADA: "NTR",
  NELLORE: "SPSR NELLORE",
  KADAPA: "Y.S.R.",
  YSR: "Y.S.R.",
  "WARANGAL URBAN": "HANUMAKONDA",
  AHMEDABAD: "AHMADABAD",
  BARODA: "VADODARA",
  BOMBAY: "MUMBAI",
  POONA: "PUNE",
  CALCUTTA: "KOLKATA",
  DELHI: "NEW DELHI",
});

const PINCODE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_PINCODE_CACHE_ENTRIES = 1000;

let indiaPincodeInstance = null;
let cachedZoneCatalog = null;
let cachedStateDistrictMap = null;
let customPincodeLookupProvider = null;
const pincodeCache = new Map();

const getPincodeInstance = () => {
  if (!indiaPincodeInstance) {
    indiaPincodeInstance = getIndiaPincode();
  }
  return indiaPincodeInstance;
};

const clearPincodeCache = () => {
  pincodeCache.clear();
};

const getCachedPincodeRecord = (pincode) => {
  const entry = pincodeCache.get(pincode);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > PINCODE_CACHE_TTL_MS) {
    pincodeCache.delete(pincode);
    return null;
  }
  return entry.record;
};

const setCachedPincodeRecord = (pincode, record) => {
  if (!pincode || !record) return;
  if (pincodeCache.size >= MAX_PINCODE_CACHE_ENTRIES) {
    const oldestKey = pincodeCache.keys().next().value;
    if (oldestKey) pincodeCache.delete(oldestKey);
  }
  pincodeCache.set(pincode, { record, cachedAt: Date.now() });
};

/**
 * Registers an optional PIN lookup provider for testing custom scenarios or error paths.
 * Pass null to restore the offline india-pincode dataset.
 */
const setPincodeLookupProvider = (providerFn) => {
  customPincodeLookupProvider = typeof providerFn === "function" ? providerFn : null;
  clearPincodeCache();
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

const normalizeWhitespaceUpper = (raw) => {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/[-_,]+/g, " ")
    .replace(/\s+/g, " ")
    .toUpperCase();
};

const normalizeIndianState = (raw) => {
  const clean = normalizeWhitespaceUpper(raw);
  if (!clean) return "";
  const aliased = STATE_ALIASES[clean] || clean;
  return CANONICAL_STATE_SET.has(aliased) ? aliased : "";
};

const normalizeDistrictName = (raw) => {
  const clean = normalizeWhitespaceUpper(raw);
  if (!clean) return "";
  return DISTRICT_ALIASES[clean] || clean;
};

/**
 * Builds and caches an authoritative Map<canonicalState, Set<canonicalDistrict>>
 * directly from india-pincode's bundled offline dataset.
 */
const getStateDistrictMap = () => {
  if (cachedStateDistrictMap) return cachedStateDistrictMap;

  const ip = getPincodeInstance();
  const map = new Map();

  for (const stateName of ALL_INDIAN_STATES) {
    const rawDistrictsResp = ip.getDistrictsByState(stateName);
    const rawDistricts = Array.isArray(rawDistrictsResp)
      ? rawDistrictsResp
      : Array.isArray(rawDistrictsResp?.data)
        ? rawDistrictsResp.data
        : [];
    const normalizedSet = new Set(
      rawDistricts.map((d) => normalizeDistrictName(d)).filter(Boolean)
    );
    map.set(stateName, normalizedSet);
  }

  cachedStateDistrictMap = map;
  return cachedStateDistrictMap;
};

/**
 * Validates that state is a known Indian State/UT and, if district is provided,
 * that the normalized district actually belongs to that state in the offline dataset.
 */
const validateStateDistrict = ({ state, district } = {}) => {
  const rawState = typeof state === "string" ? state.trim() : "";
  const rawDistrict = typeof district === "string" ? district.trim() : "";

  if (rawDistrict && !rawState) {
    return {
      valid: false,
      state: "",
      district: "",
      reason: "INVALID_DISTRICT",
      message: "Please select your state before specifying a district so your delivery zone can be verified.",
    };
  }

  if (!rawState) {
    return {
      valid: false,
      state: "",
      district: "",
      reason: "MISSING_DESTINATION",
      message: "Please select a valid Indian state or union territory.",
    };
  }

  const canonicalState = normalizeIndianState(rawState);
  if (!canonicalState) {
    return {
      valid: false,
      state: "",
      district: "",
      reason: "INVALID_STATE",
      message: "Please select a valid Indian state or union territory for delivery estimation.",
    };
  }

  if (!rawDistrict) {
    return { valid: true, state: canonicalState, district: "", reason: null, message: "" };
  }

  const cleanDistrict = normalizeDistrictName(rawDistrict);
  const validDistricts = getStateDistrictMap().get(canonicalState);
  if (!validDistricts || !validDistricts.has(cleanDistrict)) {
    return {
      valid: false,
      state: canonicalState,
      district: "",
      reason: "INVALID_DISTRICT",
      message: `Selected district "${rawDistrict}" does not belong to ${canonicalState} or could not be verified. Please choose a valid state and district combination.`,
    };
  }

  return {
    valid: true,
    state: canonicalState,
    district: cleanDistrict,
    reason: null,
    message: "",
  };
};

/**
 * Maps an Indian state and optional district to one of the 5 delivery zones from Velankanni.
 * Rejects mismatched or unverified districts instead of misclassifying them.
 */
const classifyDeliveryZone = ({ state, district } = {}) => {
  const validation = validateStateDistrict({ state, district });
  if (!validation.valid) return null;

  const { state: canonicalState, district: cleanDistrict } = validation;

  if (canonicalState === "TAMIL NADU") {
    if (cleanDistrict && NEARBY_TAMIL_NADU_DISTRICTS.has(cleanDistrict)) {
      return { ...DELIVERY_ZONES.nagapattinam_nearby, state: canonicalState, district: cleanDistrict };
    }
    return { ...DELIVERY_ZONES.tamil_nadu, state: canonicalState, district: cleanDistrict || null };
  }

  if (canonicalState === "PUDUCHERRY" && cleanDistrict && NEARBY_PUDUCHERRY_DISTRICTS.has(cleanDistrict)) {
    return { ...DELIVERY_ZONES.nagapattinam_nearby, state: canonicalState, district: cleanDistrict };
  }

  if (NEARBY_STATES.has(canonicalState)) {
    return { ...DELIVERY_ZONES.nearby_states, state: canonicalState, district: cleanDistrict || null };
  }

  if (REMOTE_STATES.has(canonicalState)) {
    return { ...DELIVERY_ZONES.remote, state: canonicalState, district: cleanDistrict || null };
  }

  return { ...DELIVERY_ZONES.other_states, state: canonicalState, district: cleanDistrict || null };
};

const buildUnavailableResult = ({
  pincode = "",
  district = null,
  state = null,
  reason = "UNAVAILABLE",
  canSelectLocationFallback = false,
  message,
} = {}) => ({
  available: false,
  status: "unavailable",
  reason,
  pincode,
  district,
  state,
  zone: null,
  zoneName: null,
  band: null,
  label: null,
  minDays: null,
  maxDays: null,
  origin: STORE_DISPATCH_LOCATION.name,
  originPincode: STORE_DISPATCH_LOCATION.pincode,
  source: null,
  isApproximate: true,
  disclaimer: ESTIMATED_DELIVERY_DISCLAIMER,
  canSelectLocationFallback,
  message:
    message ||
    "Delivery estimate unavailable for this location. You may still continue checkout without an estimate, or select a valid State & District.",
});

const buildCalculatedResult = ({ zoneInfo, pincode = "", source = "pincode_dataset" }) => {
  const locationParts = [zoneInfo.district, zoneInfo.state].filter(Boolean);
  const locationText = locationParts.length > 0 ? locationParts.join(", ") : "your destination";
  return {
    available: true,
    status: "calculated",
    reason: null,
    pincode,
    district: zoneInfo.district,
    state: zoneInfo.state,
    zone: zoneInfo.zone,
    zoneName: zoneInfo.zoneName,
    band: zoneInfo.zone,
    label: zoneInfo.label,
    minDays: zoneInfo.minDays,
    maxDays: zoneInfo.maxDays,
    origin: STORE_DISPATCH_LOCATION.name,
    originPincode: STORE_DISPATCH_LOCATION.pincode,
    source,
    isApproximate: true,
    disclaimer: ESTIMATED_DELIVERY_DISCLAIMER,
    canSelectLocationFallback: false,
    message: `Estimated delivery from Velankanni to ${locationText} (${zoneInfo.zoneName}): ${zoneInfo.label}. Estimates only, not guaranteed dates.`,
  };
};

const lookupPincodeOffline = async (cleanPincode) => {
  const cached = getCachedPincodeRecord(cleanPincode);
  if (cached) return cached;

  let record;
  if (customPincodeLookupProvider) {
    const custom = await customPincodeLookupProvider(cleanPincode);
    if (custom && custom.found && custom.state) {
      record = {
        found: true,
        district: normalizeDistrictName(custom.district || ""),
        state: normalizeIndianState(custom.state) || normalizeWhitespaceUpper(custom.state),
      };
    } else {
      record = { found: false, reason: custom?.reason || "UNKNOWN_PINCODE" };
    }
  } else {
    const ip = getPincodeInstance();
    const summary = ip.getPincodeSummary(cleanPincode);
    if (summary && summary.success && summary.data && summary.data.state) {
      record = {
        found: true,
        district: normalizeDistrictName(summary.data.district || ""),
        state: normalizeIndianState(summary.data.state) || normalizeWhitespaceUpper(summary.data.state),
      };
    } else {
      record = { found: false, reason: "UNKNOWN_PINCODE" };
    }
  }

  setCachedPincodeRecord(cleanPincode, record);
  return record;
};

/**
 * Resolves an offline delivery timeframe estimate from Velankanni (PIN 611111).
 * Uses the bundled India PIN-code dataset when a valid 6-digit PIN is known,
 * or a strictly validated State/District fallback when provided. Never guesses from PIN prefixes.
 */
const estimateDeliveryFromVelankanni = async ({ pincode, address, state, district } = {}) => {
  const explicitPin = normalizeIndianPincode(pincode);
  if (explicitPin && !isValidIndianPincode(explicitPin)) {
    return buildUnavailableResult({
      pincode: explicitPin,
      reason: "INVALID_PINCODE",
      canSelectLocationFallback: true,
      message: "Please provide a valid 6-digit Indian PIN code (e.g. 611111) to check your delivery estimate.",
    });
  }

  const cleanPincode = explicitPin || extractIndianPincode(address);
  const rawState = typeof state === "string" ? state.trim() : "";
  const rawDistrict = typeof district === "string" ? district.trim() : "";

  let validatedFallback = null;
  if (rawState) {
    validatedFallback = validateStateDistrict({ state: rawState, district: rawDistrict });
    if (!validatedFallback.valid) {
      return buildUnavailableResult({
        pincode: cleanPincode,
        district: null,
        state: null,
        reason: validatedFallback.reason,
        canSelectLocationFallback: true,
        message: validatedFallback.message,
      });
    }
  } else if (rawDistrict && !cleanPincode) {
    return buildUnavailableResult({
      pincode: "",
      district: null,
      state: null,
      reason: "INVALID_DISTRICT",
      canSelectLocationFallback: true,
      message: "Please select your state before specifying a district so your delivery zone can be verified.",
    });
  }

  if (!cleanPincode) {
    if (validatedFallback?.valid) {
      const zoneInfo = classifyDeliveryZone({
        state: validatedFallback.state,
        district: validatedFallback.district,
      });
      if (zoneInfo) {
        return buildCalculatedResult({ zoneInfo, pincode: "", source: "state_district_selection" });
      }
    }
    return buildUnavailableResult({
      pincode: "",
      reason: "MISSING_DESTINATION",
      canSelectLocationFallback: true,
      message: "Delivery estimate unavailable. Enter a 6-digit Indian PIN code or select your state and district, or continue checkout without an estimate.",
    });
  }

  try {
    const lookup = await lookupPincodeOffline(cleanPincode);
    if (lookup && lookup.found) {
      // Recognised offline PIN data is authoritative and never overridden by customer-selected fallback fields
      const zoneInfo = classifyDeliveryZone({ state: lookup.state, district: lookup.district });
      if (zoneInfo) {
        return buildCalculatedResult({ zoneInfo, pincode: cleanPincode, source: "pincode_dataset" });
      }
      return buildUnavailableResult({
        pincode: cleanPincode,
        reason: "UNAVAILABLE",
        canSelectLocationFallback: true,
        message: `Delivery estimate unavailable: location details for PIN code ${cleanPincode} could not be verified. Select a valid state and district, or continue checkout without an estimate.`,
      });
    }

    if (rawDistrict && !rawState) {
      return buildUnavailableResult({
        pincode: cleanPincode,
        district: null,
        state: null,
        reason: "INVALID_DISTRICT",
        canSelectLocationFallback: true,
        message: "Please select your state before specifying a district so your delivery zone can be verified.",
      });
    }

    if (validatedFallback?.valid) {
      const fallbackZone = classifyDeliveryZone({
        state: validatedFallback.state,
        district: validatedFallback.district,
      });
      if (fallbackZone) {
        return buildCalculatedResult({
          zoneInfo: fallbackZone,
          pincode: cleanPincode,
          source: "state_district_fallback",
        });
      }
    }

    const reason = lookup?.reason || "UNKNOWN_PINCODE";
    const message =
      reason === "UNKNOWN_PINCODE"
        ? `Delivery estimate unavailable automatically because PIN code ${cleanPincode} was not found in our offline dataset. Select your State and District below, or continue checkout without an estimate.`
        : "Delivery estimate unavailable from offline PIN lookup. Select a valid State and District, or continue checkout without an estimate.";

    return buildUnavailableResult({
      pincode: cleanPincode,
      reason,
      canSelectLocationFallback: true,
      message,
    });
  } catch (err) {
    console.error("Offline delivery lookup error:", err?.message || err);
    if (validatedFallback?.valid) {
      const fallbackZone = classifyDeliveryZone({
        state: validatedFallback.state,
        district: validatedFallback.district,
      });
      if (fallbackZone) {
        return buildCalculatedResult({
          zoneInfo: fallbackZone,
          pincode: cleanPincode,
          source: "state_district_fallback",
        });
      }
    }
    return buildUnavailableResult({
      pincode: cleanPincode,
      reason: "UNAVAILABLE",
      canSelectLocationFallback: true,
    });
  }
};

/**
 * Returns configurable delivery zones, origin details, and India state/district options
 * sourced from the offline dataset for frontend fallback selectors.
 */
const getDeliveryZoneCatalog = () => {
  if (cachedZoneCatalog) return cachedZoneCatalog;

  const stateDistrictMap = getStateDistrictMap();
  const states = [...ALL_INDIAN_STATES];
  const districtsByState = {};

  for (const stateName of states) {
    const distSet = stateDistrictMap.get(stateName) || new Set();
    districtsByState[stateName] = Array.from(distSet).sort((a, b) => a.localeCompare(b));
  }

  cachedZoneCatalog = {
    origin: STORE_DISPATCH_LOCATION,
    disclaimer: ESTIMATED_DELIVERY_DISCLAIMER,
    zones: Object.values(DELIVERY_ZONES),
    nearbyDistricts: {
      tamilNadu: ["NAGAPATTINAM", "MAYILADUTHURAI", "THIRUVARUR", "THANJAVUR", "CUDDALORE"],
      puducherry: ["KARAIKAL"],
    },
    states,
    districtsByState,
  };
  return cachedZoneCatalog;
};

module.exports = {
  STORE_DISPATCH_LOCATION,
  ESTIMATED_DELIVERY_DISCLAIMER,
  DELIVERY_ZONES,
  NEARBY_TAMIL_NADU_DISTRICTS,
  NEARBY_PUDUCHERRY_DISTRICTS,
  NEARBY_STATES,
  REMOTE_STATES,
  ALL_INDIAN_STATES,
  clearPincodeCache,
  clearDistanceCache: clearPincodeCache,
  setPincodeLookupProvider,
  normalizeIndianPincode,
  isValidIndianPincode,
  extractIndianPincode,
  normalizeIndianState,
  normalizeDistrictName,
  getStateDistrictMap,
  validateStateDistrict,
  classifyDeliveryZone,
  estimateDeliveryFromVelankanni,
  getDeliveryZoneCatalog,
};
