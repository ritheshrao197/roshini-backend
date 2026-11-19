/**
 * Delivery charge calculation — India Post Contractual (BNPL) tariff, effective 01.08.2026.
 * Origin: 574227 (Moodbidri, Karnataka). Tariff values are INCLUSIVE of 18% GST.
 *
 * Store rule: orders with a cart subtotal above ₹500 get ₹50 off the delivery charge.
 */

const ORIGIN_PINCODE = "574227";
const DELIVERY_DISCOUNT_THRESHOLD = 500; // subtotal must be strictly greater than this
const DELIVERY_DISCOUNT_AMOUNT = 50;
const DEFAULT_ITEM_WEIGHT_GRAMS = 500; // used when a product has no usable weight
const MAX_WEIGHT_GRAMS = 35000;
const DEFAULT_SERVICE = (process.env.SHIPPING_SERVICE || "PARCEL").toUpperCase();

const ZONE_NAMES = ["Local", "Within State", "Zone / Metro", "Other States"];

const CONTRACTUAL_TARIFFS = {
  PARCEL: {
    slabs: [
      { max: 500, rates: [31, 37, 40, 41] },
      { max: 1000, rates: [37, 52, 61, 67] },
      { max: 1500, rates: [42, 68, 82, 94] },
      { max: 2000, rates: [53, 94, 118, 135] },
      { max: 3000, rates: [67, 118, 147, 171] },
      { max: 4000, rates: [81, 142, 178, 207] },
      { max: 5000, rates: [95, 166, 207, 241] },
    ],
    addPerKg: [17.73, 23.6, 29.47, 35.4],
  },
  SPEED_POST: {
    slabs: [
      { max: 500, rates: [34, 42, 48, 55] },
      { max: 1000, rates: [37, 57, 77, 83] },
      { max: 1500, rates: [42, 76, 130, 178] },
      { max: 2000, rates: [53, 105, 166, 224] },
      { max: 3000, rates: [67, 131, 224, 296] },
      { max: 4000, rates: [81, 157, 277, 359] },
      { max: 5000, rates: [95, 184, 325, 414] },
    ],
    addPerKg: [17.73, 29.53, 70.8, 76.67],
  },
};

/** Zone index from origin 574227: 0 Local, 1 Within State, 2 Zone/Metro, 3 Other States. */
function resolveZone(pincode) {
  const pin = String(pincode || "").trim();
  if (!/^\d{6}$/.test(pin)) return 3; // unknown destination → charge the highest zone
  const prefix2 = parseInt(pin.slice(0, 2), 10);
  const prefix3 = parseInt(pin.slice(0, 3), 10);
  const metroPrefixes3 = [110, 400, 500, 600, 700];
  const southZonePrefixes2 = [50, 51, 52, 53, 60, 61, 62, 63, 64, 67, 68, 69];

  if (pin === ORIGIN_PINCODE) return 0;
  if (prefix2 >= 56 && prefix2 <= 59) return 1;
  if (prefix3 === 403 || southZonePrefixes2.includes(prefix2) || metroPrefixes3.includes(prefix3)) return 2;
  return 3;
}

/** India Post tariff (GST-inclusive) for a chargeable weight and zone. */
function tariffFor(chargeableWeightGrams, zoneIndex, service = DEFAULT_SERVICE) {
  const tariff = CONTRACTUAL_TARIFFS[service] || CONTRACTUAL_TARIFFS.PARCEL;
  const weight = Math.min(Math.max(chargeableWeightGrams, 1), MAX_WEIGHT_GRAMS);
  if (weight <= 5000) {
    return tariff.slabs.find((s) => weight <= s.max).rates[zoneIndex];
  }
  const base5Kg = tariff.slabs[tariff.slabs.length - 1].rates[zoneIndex];
  const extraKg = Math.ceil((weight - 5000) / 1000);
  return Math.round(base5Kg + extraKg * tariff.addPerKg[zoneIndex]);
}

/** Parse labels like "500g", "1kg", "1.5 KG", "250 ml" into grams. Returns null if unparseable. */
function parseWeightToGrams(label) {
  if (label === undefined || label === null) return null;
  const match = String(label).trim().toLowerCase().match(/^([\d.]+)\s*(kg|kgs|g|gm|gms|grams?|ml|l|ltr|litres?|liters?)?$/);
  if (!match) return null;
  const value = parseFloat(match[1]);
  if (!isFinite(value) || value <= 0) return null;
  const unit = match[2] || "g";
  if (["kg", "kgs", "l", "ltr", "litre", "litres", "liter", "liters"].includes(unit)) return value * 1000;
  return value; // g / ml (≈ g)
}

/** Per-unit weight in grams for a product (and optional matched variant). */
function itemWeightGrams(product, variant) {
  const fromVariant = variant ? parseWeightToGrams(variant.weight) : null;
  if (fromVariant) return fromVariant;
  if (product && Number(product.shippingWeight) > 0) return Number(product.shippingWeight) * 1000; // stored in kg
  const fromProduct = product ? parseWeightToGrams(product.productWeight) : null;
  if (fromProduct) return fromProduct;
  return DEFAULT_ITEM_WEIGHT_GRAMS;
}

/** Pull the 6-digit pincode out of an address string ("..., Karnataka - 560001, India"). */
function extractPincode(address) {
  const matches = String(address || "").match(/\b\d{6}\b/g);
  return matches ? matches[matches.length - 1] : null;
}

/**
 * Compute the delivery charge for an order.
 * @param {Object} params
 * @param {Number} params.subtotal - cart subtotal in ₹
 * @param {Number} params.weightGrams - total parcel weight
 * @param {String} params.pincode - destination pincode
 */
function quote({ subtotal, weightGrams, pincode, service = DEFAULT_SERVICE }) {
  const zoneIndex = resolveZone(pincode);
  const grossCharge = tariffFor(weightGrams, zoneIndex, service);
  const deliveryDiscount =
    subtotal > DELIVERY_DISCOUNT_THRESHOLD ? Math.min(DELIVERY_DISCOUNT_AMOUNT, grossCharge) : 0;

  return {
    origin: ORIGIN_PINCODE,
    destination: pincode || null,
    service,
    zone: ZONE_NAMES[zoneIndex],
    chargeableWeightGrams: Math.ceil(weightGrams),
    grossCharge,
    deliveryDiscount,
    shippingCharge: grossCharge - deliveryDiscount,
    discountThreshold: DELIVERY_DISCOUNT_THRESHOLD,
    discountAmount: DELIVERY_DISCOUNT_AMOUNT,
  };
}

module.exports = {
  quote,
  resolveZone,
  tariffFor,
  itemWeightGrams,
  parseWeightToGrams,
  extractPincode,
  DELIVERY_DISCOUNT_THRESHOLD,
  DELIVERY_DISCOUNT_AMOUNT,
};
