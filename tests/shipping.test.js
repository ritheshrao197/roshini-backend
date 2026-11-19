const shipping = require("../services/shipping/shippingService");

describe("shippingService (India Post contractual, origin 574227)", () => {
  it("resolves zones", () => {
    expect(shipping.resolveZone("574227")).toBe(0);
    expect(shipping.resolveZone("560001")).toBe(1); // Bengaluru
    expect(shipping.resolveZone("110001")).toBe(2); // Delhi metro
    expect(shipping.resolveZone("403001")).toBe(2); // Goa
    expect(shipping.resolveZone("302001")).toBe(3); // Jaipur
    expect(shipping.resolveZone(null)).toBe(3);
  });

  it("prices slabs and per-kg increments", () => {
    expect(shipping.tariffFor(1200, 1)).toBe(68);
    expect(shipping.tariffFor(500, 3)).toBe(41);
    expect(shipping.tariffFor(5000, 3)).toBe(241);
    expect(shipping.tariffFor(6200, 1)).toBe(Math.round(166 + 2 * 23.6));
  });

  it("parses weights and extracts pincode", () => {
    expect(shipping.parseWeightToGrams("500g")).toBe(500);
    expect(shipping.parseWeightToGrams("1.5 KG")).toBe(1500);
    expect(shipping.parseWeightToGrams("abc")).toBeNull();
    expect(shipping.itemWeightGrams({ shippingWeight: 0.75 }, null)).toBe(750);
    expect(shipping.itemWeightGrams({}, null)).toBe(500);
    expect(shipping.extractPincode("A, Udupi, Karnataka - 576101, India")).toBe("576101");
  });

  it("applies ₹50 off only when subtotal > ₹500", () => {
    const at500 = shipping.quote({ subtotal: 500, weightGrams: 1000, pincode: "560001" });
    expect(at500.grossCharge).toBe(52);
    expect(at500.shippingCharge).toBe(52);

    const above = shipping.quote({ subtotal: 501, weightGrams: 1000, pincode: "560001" });
    expect(above.deliveryDiscount).toBe(50);
    expect(above.shippingCharge).toBe(2);

    const local = shipping.quote({ subtotal: 900, weightGrams: 400, pincode: "574227" });
    expect(local.shippingCharge).toBe(0); // ₹31 tariff, discount capped at the charge
  });
});
