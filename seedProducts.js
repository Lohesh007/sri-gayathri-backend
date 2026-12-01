const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const Product = require("./models/Product");

const mongoURI = process.env.MONGO_URI;

const getImageBase64 = (filename) => {
  const filePath = path.join(__dirname, "../sri-gayathri-frontend/src/assets/images", filename);
  if (fs.existsSync(filePath)) {
    const fileBuffer = fs.readFileSync(filePath);
    return `data:image/jpeg;base64,${fileBuffer.toString("base64")}`;
  }
  return "";
};

const productsToSeed = [
  // STATUES & CROSSES
  {
    name: "Vaticano Collezione Holy Family Statue (White & Gold)",
    category: "Statues",
    subcategory: "Ceramic Statues",
    image: getImageBase64("holy_family_white_gold.jpg"),
    images: [getImageBase64("holy_family_white_gold.jpg")],
    mrp: 3200,
    price: 2499,
    stock: 15,
    description: "Exquisite 12-inch White & Gold Holy Family figurine from the Vaticano Collezione series. Depicts St. Joseph, Blessed Mother Mary, and Child Jesus in radiant white robes with hand-painted gold trim. Made from high-grade ceramic resin with lily flowers and intricate base embossing.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Ornate Golden Altar Cross with Emerald Gem",
    category: "Cross",
    subcategory: "Wooden Cross",
    image: getImageBase64("golden_cross_emerald.jpg"),
    images: [getImageBase64("golden_cross_emerald.jpg")],
    mrp: 2400,
    price: 1850,
    stock: 20,
    description: "Elegant 10-inch gold-plated altar standing cross featuring a prominent multifaceted emerald green crystal gem surrounded by sunburst rays. Features a heavy carved filigree base suitable for home chapels, altars, and prayer rooms.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Gold Plated Eucharistic Monstrance (JHS)",
    category: "Statues",
    subcategory: "Fibre Statues",
    image: getImageBase64("golden_monstrance_jhs.jpg"),
    images: [getImageBase64("golden_monstrance_jhs.jpg")],
    mrp: 4990,
    price: 3850,
    stock: 10,
    description: "Traditional Catholic Eucharistic Monstrance (Ostensorium) with central JHS Sacred Host emblem and radiant sunburst ray design topped with a Holy Cross. Brass-gold electroplated finish, ideal for home adoration, chapel display, and devotional gifts.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Vaticano Collezione Sacred Heart of Jesus Statue",
    category: "Statues",
    subcategory: "Fibre Statues",
    image: getImageBase64("sacred_heart_jesus.jpg"),
    images: [getImageBase64("sacred_heart_jesus.jpg")],
    mrp: 2800,
    price: 2190,
    stock: 18,
    description: "Divine 14-inch Sacred Heart of Jesus statue wearing a rich crimson cloak with gold embroidery and blessing hand gesture showing stigmata wounds. Handcrafted from durable polymer resin with gold Vaticano Collezione nameplate.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Vaticano Collezione Holy Family Statue (Traditional Colors)",
    category: "Statues",
    subcategory: "Ceramic Statues",
    image: getImageBase64("holy_family_color.jpg"),
    images: [getImageBase64("holy_family_color.jpg")],
    mrp: 3500,
    price: 2690,
    stock: 12,
    description: "Vibrant hand-painted traditional color Holy Family statue featuring Virgin Mary in teal blue & rose tunic, St. Joseph in emerald green & gold cloak holding a T-square, and Child Jesus in white & gold raising His hand in blessing. Mounted on a heavy carved pedestal.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },

  // CHAIN ROSARIES
  {
    name: "Silver Metallic Bead Chain Rosary",
    category: "Rosaries",
    subcategory: "Chain Rosary",
    image: getImageBase64("rosary_silver_metal.jpg"),
    images: [getImageBase64("rosary_silver_metal.jpg")],
    mrp: 450,
    price: 299,
    stock: 25,
    description: "Premium silver-tone metal bead chain rosary featuring smooth metallic spherical beads linked with durable silver wire. Includes a detailed St. Benedict / Marian center medal and classic silver crucifix. Tarnish-resistant and comfortable for daily prayer or wearing as a devotional necklace.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Ruby Red Faceted Crystal Glass Rosary",
    category: "Rosaries",
    subcategory: "Chain Rosary",
    image: getImageBase64("rosary_ruby_red.jpg"),
    images: [getImageBase64("rosary_ruby_red.jpg")],
    mrp: 500,
    price: 349,
    stock: 30,
    description: "Elegant 5-decade Catholic prayer rosary featuring vibrant faceted ruby red crystal glass beads linked on a silver-plated metal chain. Reflects light beautifully under prayer candles. Features an ornate silver crucifix and Virgin Mary center medal.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Sky Blue Crystal Glass Bead Rosary",
    category: "Rosaries",
    subcategory: "Chain Rosary",
    image: getImageBase64("rosary_sky_blue.jpg"),
    images: [getImageBase64("rosary_sky_blue.jpg")],
    mrp: 500,
    price: 349,
    stock: 28,
    description: "Serene turquoise sky-blue faceted crystal glass bead rosary dedicated to Our Lady. High-clarity cut beads strung with silver-plated wire linkages, complete with a detailed crucifix and Marian centerpiece medal. Ideal for Marian devotion and holy gifts.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Iridescent Pearl White Crystal Rosary",
    category: "Rosaries",
    subcategory: "Chain Rosary",
    image: getImageBase64("rosary_pearl_white.jpg"),
    images: [getImageBase64("rosary_pearl_white.jpg")],
    mrp: 500,
    price: 349,
    stock: 25,
    description: "Pure pearl-white faceted crystal bead Catholic rosary with subtle iridescent shimmer. Hand-linked on a durable silver-finish chain with a classic Holy Cross crucifix and Virgin Mary medal. Perfect for First Communion, Confirmation, and wedding gifts.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Pastel Pistachio Green Crystal Rosary",
    category: "Rosaries",
    subcategory: "Chain Rosary",
    image: getImageBase64("rosary_pistachio_green.jpg"),
    images: [getImageBase64("rosary_pistachio_green.jpg")],
    mrp: 500,
    price: 349,
    stock: 22,
    description: "Beautiful pastel pistachio-green faceted crystal glass bead rosary. Features smooth cut-glass beads that shine delicately in natural light. Linked with silver-tone wire loops and completed with a detailed crucifix and Blessed Mother medal.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },

  // THREAD ROSARIES
  {
    name: "Smoky Crystal Seed Bead Thread Rosary",
    category: "Rosaries",
    subcategory: "Thread Rosary",
    image: getImageBase64("thread_rosary_smoky_crystal.jpg"),
    images: [getImageBase64("thread_rosary_smoky_crystal.jpg")],
    mrp: 350,
    price: 199,
    stock: 25,
    description: "Hand-threaded Catholic prayer rosary featuring dark smoky-grey faceted crystal beads interwoven with clear seed beads on a strong nylon thread cord. Features a silver-plated St. Benedict crucifix. Lightweight, non-tarnishable, and durable for everyday prayer and neck wear.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Frosted White Glass Bead Thread Rosary",
    category: "Rosaries",
    subcategory: "Thread Rosary",
    image: getImageBase64("thread_rosary_frosted_white.jpg"),
    images: [getImageBase64("thread_rosary_frosted_white.jpg")],
    mrp: 400,
    price: 249,
    stock: 30,
    description: "Serene frosted matte white glass bead thread rosary. Hand-knotted with durable white devotional cord between each decade and finished with a detailed silver crucifix. Smooth tactile feel for quiet meditation and Marian prayer.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Clear Swirl Glass Bead Thread Rosary",
    category: "Rosaries",
    subcategory: "Thread Rosary",
    image: getImageBase64("thread_rosary_clear_swirl.jpg"),
    images: [getImageBase64("thread_rosary_clear_swirl.jpg")],
    mrp: 400,
    price: 249,
    stock: 28,
    description: "Pure clear glass round bead thread rosary featuring subtle white swirl patterns inside each bead. Hand-knotted on strong white cord with a silver crucifix. Durable, comfortable to wear, and lightweight for daily devotional prayer.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Pearl White & Pink Cord Thread Rosary",
    category: "Rosaries",
    subcategory: "Thread Rosary",
    image: getImageBase64("thread_rosary_pink_pearl.jpg"),
    images: [getImageBase64("thread_rosary_pink_pearl.jpg")],
    mrp: 380,
    price: 229,
    stock: 25,
    description: "Vibrant hand-knotted thread rosary featuring glossy pearl-white round beads woven onto a durable magenta-pink prayer cord. Features a silver crucifix and St. Benedict medal. Perfect for youth, Marian devotion, and holy gifts.",
    rating: 5,
    numReviews: 0,
    reviews: []
  },
  {
    name: "Golden Metallic Seed Bead Thread Rosary",
    category: "Rosaries",
    subcategory: "Thread Rosary",
    image: getImageBase64("thread_rosary_golden_seed.jpg"),
    images: [getImageBase64("thread_rosary_golden_seed.jpg")],
    mrp: 380,
    price: 229,
    stock: 20,
    description: "Radiant golden thread rosary crafted with fine metallic gold seed beads and larger faceted golden accent beads strung on strong gold thread. Includes a matching gold-plated crucifix. Lightweight, elegant, and non-tarnishable.",
    rating: 5,
    numReviews: 0,
    reviews: []
  }
];

async function seedDB() {
  if (!mongoURI) {
    console.error("Missing MONGO_URI environment variable. Set MONGO_URI in your local .env before running seedProducts.js.");
    process.exit(1);
  }
  try {
    await mongoose.connect(mongoURI);
    console.log("Connected to MongoDB database!");

    // Insert or update products
    for (const p of productsToSeed) {
      const existing = await Product.findOne({ name: p.name });
      if (existing) {
        await Product.findByIdAndUpdate(existing._id, p);
        console.log(`Updated product: ${p.name}`);
      } else {
        await new Product(p).save();
        console.log(`Inserted product: ${p.name}`);
      }
    }

    console.log("Database successfully seeded with ALL 15 premium products!");
    process.exit(0);
  } catch (err) {
    console.error("Seeding error:", err);
    process.exit(1);
  }
}

seedDB();
