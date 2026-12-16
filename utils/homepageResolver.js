const mongoose = require("mongoose");
const categoriesConfig = require("../config/categories");

const HERO_MODES = ["featured", "new_arrivals", "popular"];
const SECTION_MODES = ["auto", "manual"];
const MAX_SECTION_PRODUCTS = 12;
const MAX_HERO_CARDS = 10;
const SAFE_DATA_IMAGE_REGEX = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i;

const isValidHeroCardImageUrl = (url) => {
  if (url === undefined || url === null || url === "") return true;
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (trimmed.length > 2048) return false;
  return trimmed.startsWith("https://") || SAFE_DATA_IMAGE_REGEX.test(trimmed);
};

const DEFAULT_HERO_LABELS = {
  featured: "Featured Product",
  new_arrivals: "New Arrival",
  popular: "Popular Product",
};

const ALL_CATEGORY_KEYS = Object.keys(categoriesConfig);
const DEFAULT_VISIBLE_CATEGORIES = ["Rosaries", "Statues", "Photos", "Cross", "Keychain", "Others"];

// Non-completed, unpaid, cancelled, failed, or stock-errored orders must never count as genuine sales.
const INELIGIBLE_ORDER_STATUSES = new Set([
  "pendingpayment",
  "processingpayment",
  "stockissue",
  "paymentmismatch",
  "cancelled",
  "canceled",
  "failed",
  "refunded",
]);

const TEST_PRODUCT_PATTERN = /^test(\s+product)?$/i;

const getDefaultCategoriesConfig = () => {
  const ordered = [
    ...DEFAULT_VISIBLE_CATEGORIES.filter((c) => ALL_CATEGORY_KEYS.includes(c)),
    ...ALL_CATEGORY_KEYS.filter((c) => !DEFAULT_VISIBLE_CATEGORIES.includes(c)),
  ];
  return ordered.map((category, index) => ({
    category,
    visible: DEFAULT_VISIBLE_CATEGORIES.includes(category),
    order: index,
  }));
};

const getDefaultHomepageSettings = () => ({
  key: "default",
  heroMode: "featured",
  featuredProductId: null,
  heroCards: [],
  heroLabel: DEFAULT_HERO_LABELS.featured,
  carouselEnabled: true,
  slideCount: 6,
  categories: getDefaultCategoriesConfig(),
  newArrivalsMode: "auto",
  newArrivalsProductIds: [],
  newArrivalsCount: 4,
  popularMode: "auto",
  popularProductIds: [],
  popularCount: 4,
});

const normalizeCategoryKey = (rawCategory) => {
  if (typeof rawCategory !== "string") return null;
  const cleaned = rawCategory.trim().toLowerCase();
  if (!cleaned) return null;
  if (cleaned === "key chains" || cleaned === "keychains" || cleaned === "key chain") {
    return ALL_CATEGORY_KEYS.find((k) => k.toLowerCase() === "keychain") || null;
  }
  return ALL_CATEGORY_KEYS.find((k) => k.toLowerCase() === cleaned) || null;
};

const isActiveProduct = (product) =>
  Boolean(
    product &&
      product._id &&
      product.isActive !== false &&
      typeof product.name === "string" &&
      product.name.trim().length > 0 &&
      !TEST_PRODUCT_PATTERN.test(product.name.trim()) &&
      typeof product.image === "string" &&
      product.image.trim().length > 0
  );

const isEligibleSalesOrder = (order) => {
  if (!order) return false;
  const statusKey = String(order.status || "").trim().toLowerCase();
  if (!statusKey || INELIGIBLE_ORDER_STATUSES.has(statusKey)) return false;

  const totalAmount = Number(order.totalAmount || 0);
  const refundAmount = Number(order.refundAmount || 0);
  if (
    String(order.refundStatus || "").toLowerCase() === "processed" &&
    totalAmount > 0 &&
    refundAmount >= totalAmount
  ) {
    return false;
  }

  return Array.isArray(order.items) && order.items.length > 0;
};

const sanitizePublicProduct = (product, extra = {}) => ({
  _id: String(product._id),
  name: product.name,
  category: product.category,
  subcategory: product.subcategory || "",
  image: product.image,
  images: Array.isArray(product.images) ? product.images : [],
  mrp: Number(product.mrp || 0),
  price: Number(product.price || 0),
  stock: Number(product.stock || 0),
  description: typeof product.description === "string" ? product.description : "",
  rating: Number(product.rating || 0),
  numReviews: Number(product.numReviews || 0),
  createdAt: product.createdAt || null,
  ...extra,
});

const normalizeStoredCategories = (storedCategories) => {
  const defaults = getDefaultCategoriesConfig();
  if (!Array.isArray(storedCategories) || storedCategories.length === 0) {
    return defaults;
  }

  const seen = new Set();
  const normalized = [];

  for (const item of storedCategories) {
    const canonical = normalizeCategoryKey(item?.category);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    const parsedOrder = Number(item?.order);
    normalized.push({
      category: canonical,
      visible: item?.visible !== false,
      order: Number.isInteger(parsedOrder) && parsedOrder >= 0 ? parsedOrder : normalized.length,
    });
  }

  // Ensure any new categories from config/categories.js remain present cleanly.
  for (const defItem of defaults) {
    if (!seen.has(defItem.category)) {
      normalized.push({
        category: defItem.category,
        visible: false,
        order: normalized.length,
      });
    }
  }

  return normalized
    .sort((a, b) => a.order - b.order)
    .map((item, idx) => ({ ...item, order: idx }));
};

const validateCuratedProductIds = (rawIds, allProducts = [], sectionLabel = "Section") => {
  if (rawIds === undefined || rawIds === null) {
    return { ids: [] };
  }
  if (!Array.isArray(rawIds)) {
    return { error: `${sectionLabel} product selection must be a list` };
  }
  if (rawIds.length > MAX_SECTION_PRODUCTS) {
    return { error: `${sectionLabel} allows at most ${MAX_SECTION_PRODUCTS} selected products` };
  }

  const seen = new Set();
  const validated = [];

  for (const rawEntry of rawIds) {
    const rawId = typeof rawEntry === "object" && rawEntry !== null ? rawEntry._id : rawEntry;
    const idStr = String(rawId || "").trim();
    if (!idStr || !mongoose.Types.ObjectId.isValid(idStr)) {
      return { error: `${sectionLabel} contains an invalid product identifier` };
    }
    if (seen.has(idStr)) continue;

    const matched = allProducts.find((p) => String(p._id) === idStr);
    if (!matched || !isActiveProduct(matched)) {
      return { error: `${sectionLabel} contains an inactive or unknown product` };
    }

    seen.add(idStr);
    validated.push(matched._id);
  }

  return { ids: validated };
};

const parseSectionConfig = ({
  rawMode,
  rawIds,
  rawCount,
  allProducts,
  sectionLabel,
  requireManualSelection = true,
}) => {
  const mode =
    rawMode === undefined || rawMode === null
      ? "auto"
      : typeof rawMode === "string"
        ? rawMode.trim()
        : "";
  if (!SECTION_MODES.includes(mode)) {
    return { error: `${sectionLabel} mode must be 'auto' or 'manual'` };
  }

  const count = rawCount === undefined || rawCount === null ? 4 : Number(rawCount);
  if (!Number.isInteger(count) || count < 1 || count > MAX_SECTION_PRODUCTS) {
    return { error: `${sectionLabel} item count must be an integer between 1 and ${MAX_SECTION_PRODUCTS}` };
  }

  const idsResult = validateCuratedProductIds(rawIds, allProducts, sectionLabel);
  if (idsResult.error) {
    return { error: idsResult.error };
  }

  if (mode === "manual" && requireManualSelection && idsResult.ids.length === 0) {
    return { error: `Please select at least 1 active product for manual ${sectionLabel} mode` };
  }

  return {
    mode,
    count,
    productIds: idsResult.ids,
  };
};

const validateHeroSectionInput = (payload, allProducts = []) => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "Invalid homepage settings payload" };
  }

  const heroMode = typeof payload.heroMode === "string" ? payload.heroMode.trim() : "";
  if (!HERO_MODES.includes(heroMode)) {
    return { error: "Invalid hero display mode. Allowed: featured, new_arrivals, popular" };
  }

  const rawLabel = payload.heroLabel;
  if (typeof rawLabel !== "string" || !rawLabel.trim() || rawLabel.trim().length > 60) {
    return { error: "Hero label must be between 1 and 60 characters" };
  }
  const heroLabel = rawLabel.trim();

  if (typeof payload.carouselEnabled !== "boolean") {
    return { error: "carouselEnabled must be a boolean" };
  }
  const carouselEnabled = payload.carouselEnabled;

  const slideCountNum = Number(payload.slideCount);
  if (!Number.isInteger(slideCountNum) || slideCountNum < 1 || slideCountNum > MAX_HERO_CARDS) {
    return { error: `slideCount must be an integer between 1 and ${MAX_HERO_CARDS}` };
  }

  let featuredProductId = null;
  if (payload.featuredProductId !== undefined && payload.featuredProductId !== null) {
    const rawId = String(payload.featuredProductId).trim();
    if (!rawId) {
      if (heroMode === "featured" && payload.requireFeaturedProduct) {
        return { error: "Please select a valid active product for Featured Product mode" };
      }
    } else {
      if (!mongoose.Types.ObjectId.isValid(rawId)) {
        return { error: "Invalid featuredProductId format" };
      }
      const matched = allProducts.find((p) => String(p._id) === rawId);
      if (!matched || !isActiveProduct(matched)) {
        return { error: "Selected featured product does not exist or is inactive" };
      }
      featuredProductId = matched._id;
    }
  } else if (heroMode === "featured" && payload.requireFeaturedProduct) {
    return { error: "Please select an active product for Featured Product mode" };
  }

  let heroCards = [];
  if (payload.heroCards !== undefined) {
    if (!Array.isArray(payload.heroCards)) {
      return { error: "heroCards must be an array" };
    }
    if (payload.heroCards.length > MAX_HERO_CARDS) {
      return { error: `At most ${MAX_HERO_CARDS} hero cards are allowed` };
    }

    const seenCardIds = new Set();
    const normalizedCards = [];
    for (let i = 0; i < payload.heroCards.length; i += 1) {
      const card = payload.heroCards[i];
      if (!card || typeof card !== "object" || Array.isArray(card)) {
        return { error: `Invalid hero card entry at position ${i + 1}` };
      }

      const rawCardId =
        typeof card.cardId === "string" && card.cardId.trim()
          ? card.cardId.trim()
          : `hero-card-${i + 1}`;
      if (rawCardId.length > 80) {
        return { error: `Hero card ID at position ${i + 1} is too long` };
      }
      if (seenCardIds.has(rawCardId)) {
        return { error: "Duplicate hero card IDs are not allowed" };
      }
      seenCardIds.add(rawCardId);

      const rawProdId = card.productId ? String(card.productId).trim() : "";
      if (!rawProdId || !mongoose.Types.ObjectId.isValid(rawProdId)) {
        return { error: `Hero card #${i + 1} requires a valid active product` };
      }
      const matchedProduct = allProducts.find((p) => String(p._id) === rawProdId);
      if (!matchedProduct || !isActiveProduct(matchedProduct)) {
        return { error: `Selected product for hero card #${i + 1} does not exist or is inactive` };
      }

      const label = typeof card.label === "string" ? card.label.trim() : "";
      if (label.length > 60) {
        return { error: `Hero card #${i + 1} label must be 60 characters or fewer` };
      }

      const title = typeof card.title === "string" ? card.title.trim() : "";
      if (title.length > 140) {
        return { error: `Hero card #${i + 1} title must be 140 characters or fewer` };
      }

      const description = typeof card.description === "string" ? card.description.trim() : "";
      if (description.length > 400) {
        return { error: `Hero card #${i + 1} description must be 400 characters or fewer` };
      }

      const image = typeof card.image === "string" ? card.image.trim() : "";
      if (!isValidHeroCardImageUrl(image)) {
        return { error: `Hero card #${i + 1} has an invalid image URL` };
      }

      normalizedCards.push({
        cardId: rawCardId,
        productId: matchedProduct._id,
        label,
        title,
        description,
        image,
        order: i,
      });
    }

    heroCards = normalizedCards;
    if (heroCards.length > 0) {
      featuredProductId = heroCards[0].productId;
    }
  }

  return {
    value: {
      heroMode,
      featuredProductId,
      heroLabel,
      carouselEnabled,
      slideCount: slideCountNum,
      heroCards,
    },
  };
};

const validateAndNormalizeHomepageInput = (payload, allProducts = [], existingSettings = null) => {
  const heroValidation = validateHeroSectionInput(payload, allProducts);
  if (heroValidation.error) {
    return { error: heroValidation.error };
  }
  const { heroMode, featuredProductId, heroLabel, carouselEnabled, slideCount, heroCards } =
    heroValidation.value;

  const categoriesPayload =
    payload.categories === undefined && existingSettings && Array.isArray(existingSettings.categories)
      ? existingSettings.categories
      : payload.categories;

  if (!Array.isArray(categoriesPayload) || categoriesPayload.length === 0) {
    return { error: "Categories list is required" };
  }

  const seenCategories = new Set();
  const normalizedCategories = [];

  for (let i = 0; i < categoriesPayload.length; i += 1) {
    const entry = categoriesPayload[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { error: "Invalid category entry in homepage settings" };
    }
    const canonical = normalizeCategoryKey(entry.category);
    if (!canonical) {
      return { error: `Unknown category: ${String(entry.category || "")}` };
    }
    if (seenCategories.has(canonical)) {
      return { error: `Duplicate category entry: ${canonical}` };
    }
    if (typeof entry.visible !== "boolean") {
      return { error: `Visibility flag for ${canonical} must be a boolean` };
    }
    const orderNum = entry.order === undefined ? i : Number(entry.order);
    if (!Number.isInteger(orderNum) || orderNum < 0) {
      return { error: `Display order for ${canonical} must be a non-negative integer` };
    }

    seenCategories.add(canonical);
    normalizedCategories.push({
      category: canonical,
      visible: entry.visible,
      order: orderNum,
    });
  }

  for (const canonical of ALL_CATEGORY_KEYS) {
    if (!seenCategories.has(canonical)) {
      normalizedCategories.push({
        category: canonical,
        visible: false,
        order: normalizedCategories.length,
      });
    }
  }

  const orderedCategories = normalizedCategories
    .sort((a, b) => a.order - b.order)
    .map((item, idx) => ({ ...item, order: idx }));

  const useExistingNewArrivals =
    existingSettings &&
    payload.newArrivalsMode === undefined &&
    payload.newArrivalsProductIds === undefined &&
    payload.newArrivalsCount === undefined;

  const newArrivalsConfig = parseSectionConfig({
    rawMode: useExistingNewArrivals ? existingSettings.newArrivalsMode : payload.newArrivalsMode,
    rawIds: useExistingNewArrivals
      ? existingSettings.newArrivalsProductIds
      : payload.newArrivalsProductIds,
    rawCount: useExistingNewArrivals ? existingSettings.newArrivalsCount : payload.newArrivalsCount,
    allProducts,
    sectionLabel: "New Arrivals",
    requireManualSelection: useExistingNewArrivals ? false : !payload.allowEmptyManualSelection,
  });
  if (newArrivalsConfig.error) {
    return { error: newArrivalsConfig.error };
  }

  const useExistingPopular =
    existingSettings &&
    payload.popularMode === undefined &&
    payload.popularProductIds === undefined &&
    payload.popularCount === undefined;

  const popularConfig = parseSectionConfig({
    rawMode: useExistingPopular ? existingSettings.popularMode : payload.popularMode,
    rawIds: useExistingPopular ? existingSettings.popularProductIds : payload.popularProductIds,
    rawCount: useExistingPopular ? existingSettings.popularCount : payload.popularCount,
    allProducts,
    sectionLabel: "Popular Products",
    requireManualSelection: useExistingPopular ? false : !payload.allowEmptyManualSelection,
  });
  if (popularConfig.error) {
    return { error: popularConfig.error };
  }

  return {
    value: {
      heroMode,
      featuredProductId,
      heroLabel,
      carouselEnabled,
      slideCount,
      heroCards,
      categories: orderedCategories,
      newArrivalsMode: newArrivalsConfig.mode,
      newArrivalsProductIds: newArrivalsConfig.productIds,
      newArrivalsCount: newArrivalsConfig.count,
      popularMode: popularConfig.mode,
      popularProductIds: popularConfig.productIds,
      popularCount: popularConfig.count,
    },
  };
};

const rankPopularProducts = (newestActive = [], allOrders = [], limit = 4) => {
  const eligibleOrders = (Array.isArray(allOrders) ? allOrders : []).filter(isEligibleSalesOrder);
  const salesByProductId = new Map();

  for (const order of eligibleOrders) {
    const seenInOrder = new Set();
    for (const item of order.items) {
      const pid = item?.productId ? String(item.productId) : "";
      if (!pid) continue;
      const qty = Number(item?.quantity || 0);
      if (!Number.isFinite(qty) || qty <= 0) continue;

      const current = salesByProductId.get(pid) || { unitsSold: 0, orderCount: 0 };
      current.unitsSold += qty;
      if (!seenInOrder.has(pid)) {
        current.orderCount += 1;
        seenInOrder.add(pid);
      }
      salesByProductId.set(pid, current);
    }
  }

  const activeById = new Map(newestActive.map((p) => [String(p._id), p]));
  const soldProducts = [];
  for (const [pid, stats] of salesByProductId.entries()) {
    const product = activeById.get(pid);
    if (product) {
      soldProducts.push({ product, ...stats });
    }
  }

  soldProducts.sort((a, b) => {
    if (b.unitsSold !== a.unitsSold) return b.unitsSold - a.unitsSold;
    if (b.orderCount !== a.orderCount) return b.orderCount - a.orderCount;
    const timeA = a.product.createdAt ? new Date(a.product.createdAt).getTime() : 0;
    const timeB = b.product.createdAt ? new Date(b.product.createdAt).getTime() : 0;
    return timeB - timeA;
  });

  if (soldProducts.length > 0) {
    const soldIds = new Set(soldProducts.map((s) => String(s.product._id)));
    const padding = newestActive
      .filter((p) => !soldIds.has(String(p._id)))
      .map((p) => ({ product: p, unitsSold: 0, orderCount: 0, isFallback: true }));

    const combined = [...soldProducts, ...padding].slice(0, limit);
    return {
      products: combined.map((entry) =>
        sanitizePublicProduct(entry.product, {
          salesBacked: !entry.isFallback,
          ...(entry.isFallback ? {} : { unitsSold: entry.unitsSold }),
        })
      ),
      meta: {
        mode: "auto",
        hasReliableSalesData: true,
        eligibleOrderCount: eligibleOrders.length,
        salesBackedCount: soldProducts.length,
        fallbackUsed: soldProducts.length < limit && padding.length > 0,
        message:
          soldProducts.length >= limit
            ? `Ranked from ${eligibleOrders.length} completed non-cancelled orders.`
            : `Ranked ${soldProducts.length} purchased item(s) from ${eligibleOrders.length} completed order(s); remaining slots use active catalog items.`,
      },
    };
  }

  const ratingSorted = [...newestActive].sort((a, b) => {
    if (Number(b.numReviews || 0) !== Number(a.numReviews || 0)) {
      return Number(b.numReviews || 0) - Number(a.numReviews || 0);
    }
    if (Number(b.rating || 0) !== Number(a.rating || 0)) {
      return Number(b.rating || 0) - Number(a.rating || 0);
    }
    return 0;
  });

  return {
    products: ratingSorted.slice(0, limit).map((p) =>
      sanitizePublicProduct(p, { salesBacked: false })
    ),
    meta: {
      mode: "auto",
      hasReliableSalesData: false,
      eligibleOrderCount: eligibleOrders.length,
      salesBackedCount: 0,
      fallbackUsed: true,
      message:
        "No eligible non-cancelled order sales data is available yet; safely falling back to active catalog items.",
    },
  };
};

const normalizeStoredIds = (rawList) =>
  Array.isArray(rawList)
    ? Array.from(new Set(rawList.map((id) => String(id || "").trim()).filter(Boolean)))
    : [];

const resolveCuratedProductList = (productIds = [], activeById = new Map()) =>
  productIds
    .map((id) => activeById.get(id))
    .filter(Boolean)
    .map((product) => sanitizePublicProduct(product, { curated: true }));

const resolveHomepagePayload = (rawSettings, allProducts = [], allOrders = []) => {
  const defaults = getDefaultHomepageSettings();
  const rawNewArrivalsCount = Number(rawSettings?.newArrivalsCount);
  const rawPopularCount = Number(rawSettings?.popularCount);

  const rawHeroCards = Array.isArray(rawSettings?.heroCards) ? rawSettings.heroCards : [];
  const normalizedHeroCards = rawHeroCards
    .filter((card) => card && typeof card === "object" && card.productId)
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
    .slice(0, MAX_HERO_CARDS)
    .map((card, idx) => ({
      cardId:
        typeof card.cardId === "string" && card.cardId.trim()
          ? card.cardId.trim()
          : `hero-card-${idx + 1}`,
      productId: String(card.productId),
      label: typeof card.label === "string" ? card.label.trim() : "",
      title: typeof card.title === "string" ? card.title.trim() : "",
      description: typeof card.description === "string" ? card.description.trim() : "",
      image: typeof card.image === "string" ? card.image.trim() : "",
      order: idx,
    }));

  const settings = {
    heroMode: HERO_MODES.includes(rawSettings?.heroMode) ? rawSettings.heroMode : defaults.heroMode,
    featuredProductId:
      normalizedHeroCards.length > 0
        ? normalizedHeroCards[0].productId
        : rawSettings?.featuredProductId
          ? String(rawSettings.featuredProductId)
          : null,
    heroLabel:
      typeof rawSettings?.heroLabel === "string" && rawSettings.heroLabel.trim()
        ? rawSettings.heroLabel.trim()
        : DEFAULT_HERO_LABELS[rawSettings?.heroMode] || defaults.heroLabel,
    carouselEnabled:
      typeof rawSettings?.carouselEnabled === "boolean" ? rawSettings.carouselEnabled : defaults.carouselEnabled,
    slideCount:
      Number.isInteger(Number(rawSettings?.slideCount)) &&
      Number(rawSettings.slideCount) >= 1 &&
      Number(rawSettings.slideCount) <= MAX_HERO_CARDS
        ? Number(rawSettings.slideCount)
        : defaults.slideCount,
    heroCards: normalizedHeroCards,
    categories: normalizeStoredCategories(rawSettings?.categories),
    newArrivalsMode: SECTION_MODES.includes(rawSettings?.newArrivalsMode)
      ? rawSettings.newArrivalsMode
      : defaults.newArrivalsMode,
    newArrivalsProductIds: normalizeStoredIds(rawSettings?.newArrivalsProductIds),
    newArrivalsCount:
      Number.isInteger(rawNewArrivalsCount) && rawNewArrivalsCount >= 1 && rawNewArrivalsCount <= MAX_SECTION_PRODUCTS
        ? rawNewArrivalsCount
        : defaults.newArrivalsCount,
    popularMode: SECTION_MODES.includes(rawSettings?.popularMode)
      ? rawSettings.popularMode
      : defaults.popularMode,
    popularProductIds: normalizeStoredIds(rawSettings?.popularProductIds),
    popularCount:
      Number.isInteger(rawPopularCount) && rawPopularCount >= 1 && rawPopularCount <= MAX_SECTION_PRODUCTS
        ? rawPopularCount
        : defaults.popularCount,
    updatedAt: rawSettings?.updatedAt || null,
  };

  const activeProducts = (Array.isArray(allProducts) ? allProducts : []).filter(isActiveProduct);
  const newestActive = [...activeProducts].sort((a, b) => {
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return timeB - timeA;
  });
  const activeById = new Map(newestActive.map((p) => [String(p._id), p]));

  const maxSlides = settings.carouselEnabled ? settings.slideCount : 1;
  let heroSlides = [];
  let popularityMeta = {
    hasReliableSalesData: false,
    eligibleOrderCount: 0,
    fallbackUsed: false,
    message: "",
  };

  if (settings.heroMode === "featured") {
    if (settings.heroCards.length > 0) {
      const targetCards = settings.carouselEnabled
        ? settings.heroCards
        : settings.heroCards.slice(0, 1);
      heroSlides = targetCards
        .map((card, idx) => {
          const matchedProduct = activeById.get(card.productId);
          if (!matchedProduct) return null;
          const base = sanitizePublicProduct(matchedProduct, {
            isSelectedFeatured: idx === 0,
            isCustomHeroCard: true,
          });
          return {
            ...base,
            cardId: card.cardId,
            order: card.order,
            heroLabel: card.label || settings.heroLabel,
            name: card.title || base.name,
            description: card.description || base.description,
            image: card.image || base.image,
          };
        })
        .filter(Boolean);
    }

    if (heroSlides.length === 0) {
      const selected = settings.featuredProductId
        ? activeById.get(settings.featuredProductId) || null
        : null;

      if (selected) {
        const remaining = newestActive.filter((p) => String(p._id) !== String(selected._id));
        heroSlides = [selected, ...remaining]
          .slice(0, maxSlides)
          .map((p, idx) =>
            sanitizePublicProduct(p, {
              isSelectedFeatured: idx === 0,
              cardId: `hero-card-${idx + 1}`,
              order: idx,
              heroLabel: settings.heroLabel,
            })
          );
      } else {
        heroSlides = newestActive.slice(0, maxSlides).map((p, idx) =>
          sanitizePublicProduct(p, {
            cardId: `hero-card-${idx + 1}`,
            order: idx,
            heroLabel: settings.heroLabel,
          })
        );
      }
    }
  } else if (settings.heroMode === "new_arrivals") {
    heroSlides = newestActive.slice(0, maxSlides).map((p, idx) =>
      sanitizePublicProduct(p, {
        cardId: `hero-card-${idx + 1}`,
        order: idx,
        heroLabel: settings.heroLabel,
      })
    );
  } else if (settings.heroMode === "popular") {
    const heroPopular = rankPopularProducts(newestActive, allOrders, maxSlides);
    heroSlides = heroPopular.products.map((p, idx) => ({
      ...p,
      cardId: `hero-card-${idx + 1}`,
      order: idx,
      heroLabel: settings.heroLabel,
    }));
    popularityMeta = heroPopular.meta;
  }

  let newArrivalsProducts = [];
  let newArrivalsMeta = {
    mode: settings.newArrivalsMode,
    curatedCount: 0,
    message: "",
  };

  if (settings.newArrivalsMode === "manual") {
    newArrivalsProducts = resolveCuratedProductList(settings.newArrivalsProductIds, activeById);
    newArrivalsMeta = {
      mode: "manual",
      curatedCount: newArrivalsProducts.length,
      message: `Showing ${newArrivalsProducts.length} manually curated item(s) in admin-selected order.`,
    };
  } else {
    newArrivalsProducts = newestActive
      .slice(0, settings.newArrivalsCount)
      .map((p) => sanitizePublicProduct(p, { curated: false }));
    newArrivalsMeta = {
      mode: "auto",
      curatedCount: newArrivalsProducts.length,
      message: `Showing top ${newArrivalsProducts.length} active product(s) sorted automatically by creation date.`,
    };
  }

  let popularProducts = [];
  let popularSectionMeta = {
    mode: settings.popularMode,
    hasReliableSalesData: false,
    eligibleOrderCount: 0,
    fallbackUsed: false,
    message: "",
  };

  if (settings.popularMode === "manual") {
    popularProducts = resolveCuratedProductList(settings.popularProductIds, activeById);
    popularSectionMeta = {
      mode: "manual",
      hasReliableSalesData: null,
      eligibleOrderCount: 0,
      fallbackUsed: false,
      curatedCount: popularProducts.length,
      message: `Showing ${popularProducts.length} manually curated popular item(s) in admin-selected order.`,
    };
  } else {
    const rankedPopular = rankPopularProducts(newestActive, allOrders, settings.popularCount);
    popularProducts = rankedPopular.products;
    popularSectionMeta = rankedPopular.meta;
  }

  const productImageByCategory = new Map();
  const productCountByCategory = new Map();
  for (const product of newestActive) {
    const catKey = normalizeCategoryKey(product.category);
    if (!catKey) continue;
    productCountByCategory.set(catKey, (productCountByCategory.get(catKey) || 0) + 1);
    if (!productImageByCategory.has(catKey)) {
      productImageByCategory.set(catKey, product.image);
    }
  }

  const categories = settings.categories
    .filter((entry) => entry.visible)
    .map((entry) => ({
      category: entry.category,
      order: entry.order,
      visible: true,
      productCount: productCountByCategory.get(entry.category) || 0,
      sampleProductImage: productImageByCategory.get(entry.category) || null,
    }));

  const publicSettings = {
    heroMode: settings.heroMode,
    featuredProductId: settings.featuredProductId,
    heroLabel: settings.heroLabel,
    carouselEnabled: settings.carouselEnabled,
    slideCount: settings.slideCount,
    heroCards: settings.heroCards,
    categories: settings.categories,
    newArrivalsMode: settings.newArrivalsMode,
    newArrivalsProductIds: settings.newArrivalsProductIds,
    newArrivalsCount: settings.newArrivalsCount,
    popularMode: settings.popularMode,
    popularProductIds: settings.popularProductIds,
    popularCount: settings.popularCount,
    updatedAt: settings.updatedAt,
  };

  return {
    settings: publicSettings,
    resolved: {
      heroMode: settings.heroMode,
      heroLabel: settings.heroLabel,
      carouselEnabled: settings.carouselEnabled,
      slideCount: settings.slideCount,
      heroCards: settings.heroCards,
      heroSlides,
      categories,
      popularityMeta,
      newArrivalsMode: settings.newArrivalsMode,
      newArrivalsCount: settings.newArrivalsCount,
      newArrivalsProducts,
      newArrivalsMeta,
      popularMode: settings.popularMode,
      popularCount: settings.popularCount,
      popularProducts,
      popularSectionMeta,
    },
  };
};

module.exports = {
  HERO_MODES,
  SECTION_MODES,
  MAX_HERO_CARDS,
  MAX_SECTION_PRODUCTS,
  DEFAULT_HERO_LABELS,
  ALL_CATEGORY_KEYS,
  DEFAULT_VISIBLE_CATEGORIES,
  getDefaultCategoriesConfig,
  getDefaultHomepageSettings,
  normalizeCategoryKey,
  isActiveProduct,
  isEligibleSalesOrder,
  validateHeroSectionInput,
  validateAndNormalizeHomepageInput,
  resolveHomepagePayload,
};
