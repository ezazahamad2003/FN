const test = require("node:test");
const assert = require("node:assert/strict");
const rules = require("../onboardingRules");


test("the mega menu item is named without the collection's ordinal", () => {
  // Live megamenu: 108 department entries, none carrying an "N." prefix.
  assert.equal(rules.megaMenuItemTitle("1. Vacaville Fire Department"), "Vacaville Fire Department");
  assert.equal(rules.megaMenuItemTitle("2. Local 1171 Apparel"), "Local 1171 Apparel");
  assert.equal(rules.megaMenuItemTitle("10. Some Store"), "Some Store");
  // Already plain, or empty, is left alone.
  assert.equal(rules.megaMenuItemTitle("Bishop Fire Department"), "Bishop Fire Department");
  assert.equal(rules.megaMenuItemTitle(""), "");
  // A number that is part of the name is not an ordinal.
  assert.equal(rules.megaMenuItemTitle("Local 1243"), "Local 1243");
});

test("sizes: alpha, tall, hats, numeric, waist x inseam, fitted", () => {
  assert.deepEqual(rules.normalizeSize("s"), { size: "S", kind: "alpha" });
  assert.deepEqual(rules.normalizeSize("2xl"), { size: "2XL", kind: "alpha" });
  assert.deepEqual(rules.normalizeSize("XXL"), { size: "2XL", kind: "alpha" });
  assert.deepEqual(rules.normalizeSize("xlt"), { size: "XLT", kind: "tall" });
  assert.deepEqual(rules.normalizeSize("one size"), { size: "OSFA", kind: "hat" });
  assert.deepEqual(rules.normalizeSize("s/m"), { size: "S/M", kind: "hat" });
  assert.deepEqual(rules.normalizeSize("34"), { size: "34", kind: "numeric" });
  assert.deepEqual(rules.normalizeSize("30x32"), { size: "30x32", kind: "waistInseam" });
  assert.deepEqual(rules.normalizeSize("30 / 32"), { size: "30x32", kind: "waistInseam" });
  assert.deepEqual(rules.normalizeSize("7 1/8"), { size: "71/8", kind: "fitted" });
  assert.deepEqual(rules.normalizeSize("27"), { size: "27", kind: "numeric" });
  assert.deepEqual(rules.normalizeSize("0"), { size: "0", kind: "numeric" });
  assert.deepEqual(rules.normalizeSize("2"), { size: "2", kind: "numeric" });
  assert.deepEqual(rules.normalizeSize("08"), { size: "8", kind: "numeric" });
  assert.deepEqual(rules.normalizeSize("00"), { size: "00", kind: "numeric" });
  assert.deepEqual(rules.expandSizeRange("0-20"), ["0", "2", "4", "6", "8", "10", "12", "14", "16", "18", "20"]);
  assert.deepEqual(rules.expandSizeRange("6-8", { hat: true }), ["6-8"]);
  // Toddler sizes (Dan, 2026-12-08).
  assert.deepEqual(rules.normalizeSize("2t"), { size: "2T", kind: "toddler" });
  assert.deepEqual(rules.normalizeSize("3T"), { size: "3T", kind: "toddler" });
  assert.deepEqual(rules.normalizeSize("4 T"), { size: "4T", kind: "toddler" });
  assert.deepEqual(rules.normalizeSize("Toddler 2T"), { size: "2T", kind: "toddler" });
  assert.deepEqual(rules.expandSizeRange("2T-4T"), ["2T", "3T", "4T"]);
  assert.deepEqual(rules.expandSizeRange("2t to 3t"), ["2T", "3T"]);
  assert.ok(rules.normalizeSize("5T").error);
  assert.ok(rules.normalizeSize("57").error);
  assert.ok(rules.normalizeSize("giant").error);
  assert.ok(rules.normalizeSize("").error);
});

test("decoration codes: parse, order, two digits, print and embroidery together", () => {
  const nd = rules.normalizeDecorations("B01/F01");
  assert.deepEqual(nd.codes, ["F01", "B01"]);
  assert.equal(nd.method, "print");
  assert.deepEqual(rules.normalizeDecorations(["ls01", "rs01", "b02", "f01"]).codes, ["F01", "B02", "RS01", "LS01"]);
  assert.deepEqual(rules.normalizeDecorations("E02, E01").codes, ["E01", "E02"]);
  // Print and embroidery share an item since Dan's 2026-11-02 call: the EWP
  // job shirt has an embroidered front crest and a printed full back.
  const mixed = rules.normalizeDecorations("E02/B02");
  assert.deepEqual(mixed.errors, []);
  assert.deepEqual(mixed.codes, ["E02", "B02"], "an E code with no placement counts as the front");
  assert.equal(mixed.method, rules.DECORATION_MIXED);
  // SKU order follows the garment — front, back, right sleeve, left sleeve —
  // so an E code goes where the row placed it (Noroton Heights, 2026-11-18:
  // the crews' SKUs had gone out as B01/E01 for a row that read E01/B01).
  assert.deepEqual(rules.normalizeDecorations("E01/B01", { placements: { E01: "F" } }).codes, ["E01", "B01"]);
  assert.deepEqual(rules.normalizeDecorations("E01/F01", { placements: { E01: "B" } }).codes, ["F01", "E01"]);
  assert.deepEqual(rules.normalizeDecorations("LS01/E01/RS01/F02", { placements: { E01: "RS" } }).codes, ["F02", "RS01", "E01", "LS01"]);
  assert.deepEqual(rules.normalizeDecorations("E02/E01", { placements: { E01: "B", E02: "F" } }).codes, ["E02", "E01"]);
  assert.deepEqual(rules.normalizeDecorations("E01/E02/E03", { placements: {} }).codes, ["E01", "E02", "E03"], "Class B shoulders: no placement, number order");
  assert.ok(rules.normalizeDecorations("F1").errors.length);
  assert.ok(rules.normalizeDecorations("F001").errors.length);
  assert.ok(rules.normalizeDecorations("X01").errors.length);
  assert.deepEqual(rules.normalizeDecorations("").codes, []);
});

test("decoration files must match the Omni Printer file names", () => {
  const r = rules.matchDecorationFiles("VAC", ["F01", "B01", "RS01"], ["VAC-F01.png", "vac-b01.PNG", "other.png"]);
  assert.deepEqual(r.matched, { F01: "VAC-F01.png", B01: "vac-b01.PNG" });
  assert.deepEqual(r.missing, ["RS01"]);
  assert.equal(rules.decorationFileStem("VAC", "F01"), "VAC-F01");
});

test("colour codes: exact, duplicates resolved to preferred with warning, unknown proposes", () => {
  assert.equal(rules.resolveColorCode("Navy").code, "NVY");
  assert.equal(rules.resolveColorCode("midnight navy").code, "MN");
  assert.equal(rules.resolveColorCode("Charcoal / Neon Yellow").code, "CNY");
  const black = rules.resolveColorCode("Black");
  assert.equal(black.code, "BLK");
  assert.match(black.warning, /duplicate/i);
  const charcoal = rules.resolveColorCode("Charcoal");
  assert.equal(charcoal.code, "CHL");
  assert.equal(rules.resolveColorCode("MN").code, "MN");
  assert.equal(rules.resolveColorCode("OSFA").missing, true);
  const unknown = rules.resolveColorCode("University Red");
  assert.equal(unknown.missing, true);
  assert.ok(unknown.proposal);
  assert.ok(unknown.alternatives.includes("UR"));
  assert.match(unknown.error, /not on the Color Code List/);
  // An unknown colour never silently reuses an existing code.
  const takenAll = rules.COLOR_CODES_SEED.map((r) => r.code);
  assert.ok(unknown.alternatives.every((c) => !takenAll.includes(c)));
});

test("department codes: proposal examples from the spec and collision flags", () => {
  const bah = rules.proposeDepartmentCodes("Bahama Fire Department");
  assert.equal(bah[0].code, "BAH");
  const gt = rules.proposeDepartmentCodes("Granville Township Fire Department", { taken: new Set(["GRA"]) });
  assert.equal(gt[0].code, "GRA");
  assert.equal(gt[0].inUse, true);
  assert.ok(gt.some((c) => c.code === "GTFD" && !c.inUse));
  assert.ok(rules.validateDepartmentCode("vac").code === "VAC");
  assert.ok(rules.validateDepartmentCode("V4C").error);
  assert.ok(rules.validateDepartmentCode("VACAV").error);
});

test("department code lookup ranks exact agency matches first", () => {
  const list = [
    { code: "VAC", agency: "Vacaville FD", city: "Vacaville" },
    { code: "VCF", agency: "Vacaville FPD", city: "Vacaville" },
    { code: "WOO", agency: "Woodbridge FPD", city: "Woodbridge" }
  ];
  const r = rules.lookupDepartmentCode("Vacaville Fire Department", list);
  assert.equal(r[0].code, "VAC");
  assert.ok(r.every((row) => row.code !== "WOO"));
  assert.equal(rules.lookupDepartmentCode("Nowhere Fire", list).length, 0);
});

test("County and City tell same-named agencies apart (live MACS rows)", () => {
  const list = [
    { code: "ACF", agency: "Alameda County FD" },
    { code: "ALA", agency: "City of Alameda FD" },
    { code: "LAC", agency: "Los Angeles County FD" },
    { code: "LFD", agency: "Los Angeles FD" },
    { code: "LKC", agency: "Lake City FPD" },
    { code: "LSH", agency: "Lake County FPD" }
  ];
  const top = (name) => rules.lookupDepartmentCode(name, list).filter((r) => r.score >= 0.95).map((r) => r.code);
  assert.deepEqual(top("Alameda Fire Department"), ["ALA"]);
  assert.deepEqual(top("Alameda County Fire Department"), ["ACF"]);
  assert.deepEqual(top("County of Los Angeles Fire Department"), ["LAC"]);
  assert.deepEqual(top("Los Angeles Fire Department"), ["LFD"]);
  assert.deepEqual(top("Lake Fire Department"), [], "neither Lake City nor Lake County is a sure match");
  assert.deepEqual(top("Lake County Fire Protection District"), ["LSH"]);
  assert.deepEqual(rules.significantWords("Butte Co FD"), ["BUTTE", "COUNTY"]);
  assert.deepEqual(rules.significantWords("City of Vacaville FD"), ["VACAVILLE"]);
});

test("names: folders, collection title, department tag", () => {
  assert.equal(rules.departmentFolderName("Vacaville Fire Department", "VAC"), "Vacaville Fire Department (VAC)");
  assert.equal(rules.productionFolderName("Vacaville Fire Department", "VAC"), "(VAC) Vacaville Fire Department");
  assert.equal(rules.collectionTitle("Vacaville Fire Department"), "1. Vacaville Fire Department");
  assert.equal(rules.collectionTitle("Vacaville Local 3501", 2), "2. Vacaville Local 3501");
  assert.equal(rules.departmentTag("  Vacaville  Fire Department "), "Vacaville Fire Department");
});

test("vendor values are exact, no hyphens", () => {
  assert.equal(rules.normalizeVendor("one-week item").vendor, "One Week Item");
  assert.equal(rules.normalizeVendor("Non-Stock Item").vendor, "Non Stock Item");
  assert.ok(rules.normalizeVendor("Backorder").error);
  assert.ok(rules.normalizeVendor("").error);
});

test("SKU examples from the spec", () => {
  assert.equal(rules.buildSku({ styleNumber: "NL3600", size: "L", colorCode: "NVY", departmentCode: "VAC", decorationCodes: ["F01", "B01"] }), "NL3600-L-NVY-VAC-F01/B01");
  assert.equal(rules.buildSku({ styleNumber: "R112", size: "OSFA", colorCode: "NVY", departmentCode: "VAC", decorationCodes: ["E01"] }), "R112-OSFA-NVY-VAC-E01");
  assert.equal(rules.buildSku({ styleNumber: "NL3600", size: "L", colorCode: "NVY", departmentCode: "VAC", decorationCodes: ["F01", "B01", "RS01"] }), "NL3600-L-NVY-VAC-F01/B01/RS01");
  assert.equal(rules.buildSku({ styleNumber: "FP52", size: "34", colorCode: "MN", departmentCode: "RIP", decorationCodes: [] }), "FP52-34-MN-RIP");
});

test("expandProduct builds the full variant matrix with unique SKUs and the right tags/options", () => {
  const r = rules.expandProduct(
    {
      brand: "Next Level",
      styleNumber: "nl3600",
      type: "T-Shirt",
      colors: ["Navy", "Midnight Navy"],
      sizes: ["S", "M", "L", "XL", "2XL", "3XL"],
      styles: [{ decorationCodes: "F01/B01" }, { decorationCodes: "F02/B01" }],
      fulfillment: "One Week Item",
      classB: false
    },
    { departmentCode: "VAC" }
  );
  assert.equal(r.ok, true, r.errors.join("; "));
  assert.equal(r.variants.length, 2 * 6 * 2);
  assert.equal(new Set(r.variants.map((v) => v.sku)).size, r.variants.length);
  assert.deepEqual(r.options.map((o) => o.name), ["Color", "Size", "Style"]);
  assert.deepEqual(r.options[2].values, ["Style 1", "Style 2"]);
  assert.deepEqual(r.product.tags, ["VAC"]);
  assert.equal(r.product.fulfillment, "One Week Item");
  assert.equal(r.product.decorationMethod, "print");
  assert.equal(r.product.title, "Next Level T-Shirt");
  const first = r.variants[0];
  assert.equal(first.sku, "NL3600-S-NVY-VAC-F01/B01");
  assert.deepEqual(first.optionValues, [
    { optionName: "Color", name: "Navy" },
    { optionName: "Size", name: "S" },
    { optionName: "Style", name: "Style 1" }
  ]);
  const style2 = r.variants.find((v) => v.style === "Style 2" && v.color === "Midnight Navy" && v.size === "3XL");
  assert.equal(style2.sku, "NL3600-3XL-MN-VAC-F02/B01");
});

test("expandProduct: embroidered hat gets the Embroidered tag, Class B gets Uniform, single style has no Style option", () => {
  const hat = rules.expandProduct(
    { brand: "Richardson", styleNumber: "R112", type: "Snapback", colors: ["Navy"], sizes: ["OSFA"], decorationCodes: "E01", fulfillment: "Non Stock Item" },
    { departmentCode: "VAC" }
  );
  assert.equal(hat.ok, true, hat.errors.join("; "));
  assert.deepEqual(hat.product.tags, ["VAC", "Embroidered"]);
  assert.deepEqual(hat.options.map((o) => o.name), ["Color", "Size"]);
  assert.equal(hat.variants[0].sku, "R112-OSFA-NVY-VAC-E01");
  const classB = rules.expandProduct(
    { brand: "Flying Cross", styleNumber: "70R95", type: "Class B Shirt", colors: ["Navy"], sizes: ["S"], decorationCodes: "E01", fulfillment: "Non Stock Item", classB: true },
    { departmentCode: "VAC" }
  );
  assert.deepEqual(classB.product.tags, ["VAC", "Embroidered", "Uniform"]);
});

test("expandProduct: a mixed item builds, missing print files, unknown colours, bad vendor", () => {
  // Dan's EWP job shirt: embroidered front crest (E02), printed full back
  // (B02), the row's method left on "embroidery". It validates, its SKU
  // lists both codes in order, and it is an Embroidered item.
  const mixed = rules.expandProduct(
    { brand: "5.11", styleNumber: "72534", type: "Job Shirt", colors: ["Navy"], sizes: ["S"], decorationMethod: "embroidery", decorationCodes: "E02/B02", fulfillment: "Non Stock Item" },
    { departmentCode: "VAC" }
  );
  assert.equal(mixed.ok, true, mixed.errors.join("; "));
  assert.equal(mixed.product.decorationMethod, rules.DECORATION_MIXED);
  assert.deepEqual(mixed.product.tags, ["VAC", "Embroidered"]);
  assert.equal(mixed.variants[0].sku, "72534-S-NVY-VAC-E02/B02", "the front crest first, then the back");
  // Noroton Heights' crew as the console saves it: the E code placed on the front.
  const noroton = rules.expandProduct(
    { brand: "Nike", styleNumber: "NKFD9863", type: "Sweatshirt", colors: ["Black"], sizes: ["S"], decorationMethod: "embroidery", decorationCodes: "E01/B01", placements: { E01: "F" }, fulfillment: "Non Stock Item" },
    { departmentCode: "NRH" }
  );
  assert.equal(noroton.variants[0].sku, "NKFD9863-S-BLK-NRH-E01/B01");
  const backCrest = rules.expandProduct(
    { brand: "Nike", styleNumber: "NKFD9863", type: "Sweatshirt", colors: ["Black"], sizes: ["S"], decorationMethod: "embroidery", decorationCodes: "E01/F01", placements: { E01: "B" }, fulfillment: "Non Stock Item" },
    { departmentCode: "NRH" }
  );
  assert.equal(backCrest.variants[0].sku, "NKFD9863-S-BLK-NRH-F01/E01", "an E code placed on the back follows the printed front");
  // A declared method still has to agree with codes that are all the other one.
  const contradicted = rules.expandProduct(
    { brand: "X", styleNumber: "X1", colors: ["Navy"], sizes: ["S"], decorationMethod: "embroidery", decorationCodes: "F01/B01", fulfillment: "One Week Item" },
    { departmentCode: "VAC" }
  );
  assert.equal(contradicted.ok, false);
  assert.ok(contradicted.errors.some((e) => /Decoration method is "embroidery" but the decoration codes are print codes/.test(e)));

  const printed = rules.expandProduct(
    { brand: "X", styleNumber: "X1", colors: ["Navy"], sizes: ["S"], decorationCodes: "F01/B01", fulfillment: "One Week Item" },
    { departmentCode: "VAC" }
  );
  // The agent builds the store from the department's own logos. Omni's
  // print-ready files are not its business — not a blocker, not a warning.
  assert.equal(printed.ok, true);
  assert.equal([...printed.errors, ...printed.warnings].some((m) => /print-ready|Omni|VAC-B01/i.test(m)), false, JSON.stringify(printed.warnings));

  const unknownColor = rules.expandProduct(
    { brand: "X", styleNumber: "X1", colors: ["University Red"], sizes: ["S"], decorationCodes: "F01", fulfillment: "One Week Item" },
    { departmentCode: "VAC" }
  );
  assert.equal(unknownColor.ok, false);
  assert.equal(unknownColor.product.colors[0].missing, true);
  assert.equal(unknownColor.variants[0].sku, null);

  const badVendor = rules.expandProduct(
    { brand: "X", styleNumber: "X1", colors: ["Navy"], sizes: ["S"], decorationCodes: "F01", fulfillment: "one-week-item" },
    { departmentCode: "VAC" }
  );
  assert.equal(badVendor.ok, true);
  assert.equal(badVendor.product.fulfillment, "One Week Item");
  const wrongVendor = rules.expandProduct(
    { brand: "X", styleNumber: "X1", colors: ["Navy"], sizes: ["S"], decorationCodes: "F01", fulfillment: "Drop Ship" },
    { departmentCode: "VAC" }
  );
  assert.ok(wrongVendor.errors.some((e) => /Vendor must be exactly/.test(e)));
});

test("expandProduct: plain stock pants have no decoration segment and an assumption", () => {
  const pants = rules.expandProduct(
    { brand: "Workrite", styleNumber: "FP52", type: "Pants", colors: ["Midnight Navy"], sizes: ["30x30", "32", "34x32"], decorationCodes: "", fulfillment: "Non Stock Item", classB: true },
    { departmentCode: "RIP" }
  );
  assert.equal(pants.ok, true, pants.errors.join("; "));
  assert.equal(pants.product.hasDecoration, false);
  assert.deepEqual(pants.product.tags, ["RIP", "Uniform"]);
  assert.equal(pants.variants[0].sku, "FP52-30x30-MN-RIP");
  assert.ok(pants.assumptions.some((a) => /stock item/.test(a)));
  assert.ok(pants.assumptions.some((a) => /waist x inseam/.test(a)));
});

test("description follows Section 11 and Appendix B exactly", () => {
  const html = rules.buildProductDescriptionHtml({
    brand: "Next Level",
    styleNumber: "NL3600",
    bullets: ["4.3-ounce, 100% combed ring spun cotton", "Side seamed"],
    measurements: { sizes: ["S", "M"], rows: [{ label: "Chest", values: ["19", "20 1/2"] }] },
    hasMockup: true,
    vendor: "Non Stock Item"
  });
  const order = [
    html.indexOf("Logo size &amp; placement are an approximation"),
    html.indexOf("<p>Next Level (NL3600)</p>"),
    html.indexOf("<li>4.3-ounce, 100% combed ring spun cotton</li>"),
    html.indexOf("<table"),
    html.indexOf("<h3>Non-Stock Item Notice</h3>")
  ];
  assert.ok(order.every((i) => i >= 0), html);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(html.includes("<strong>Please Note:</strong> Items marked <strong>Non-Stock</strong> are not kept in our warehouse."));
  const oneWeek = rules.buildProductDescriptionHtml({ brand: "Sport-Tek", styleNumber: "ST349P", bullets: [], hasMockup: false, vendor: "One Week Item" });
  assert.ok(!oneWeek.includes("Non-Stock Item Notice"));
  assert.ok(!oneWeek.includes("approximation"));
  assert.equal(rules.collectionDescriptionHtml(), rules.NON_STOCK_NOTICE_HTML);
});

test("extractDescriptionParts pulls bullets and the measurement table from a live description", () => {
  const live =
    '<p>Logo size &amp; placement are an approximation.</p>\n<p>Next Level (NL3600)</p>\n<ul>\n<li>4.3-ounce, 100% combed ring spun cotton, 32 singles</li>\n<li>Side seamed</li>\n</ul>\n<table data-sheets-baot="1" border="1"><tbody><tr><td>Chest</td><td>19</td></tr></tbody></table>';
  const parts = rules.extractDescriptionParts(live);
  assert.deepEqual(parts.bullets, ["4.3-ounce, 100% combed ring spun cotton, 32 singles", "Side seamed"]);
  assert.ok(parts.measurementsHtml.startsWith("<table"));
  assert.ok(!parts.measurementsHtml.includes("data-sheets"));
  assert.equal(parts.brandLine, "Next Level (NL3600)");
});

test("mockup file names and banner logo choice", () => {
  assert.equal(rules.mockupFileName({ departmentCode: "VAC", styleNumber: "NL3600", colorCode: "NVY", style: "Style 1", face: "front" }), "VAC_NL3600_NVY_Style1_FRONT.png");
  assert.equal(rules.mockupFileName({ departmentCode: "VAC", styleNumber: "NL3600", colorCode: "NVY", face: "back" }), "VAC_NL3600_NVY_BACK.png");
  assert.equal(rules.chooseBannerLogo([{ id: "a", role: "back" }, { id: "b", role: "scramble" }]).id, "b");
  assert.equal(rules.chooseBannerLogo([{ id: "a", role: "chest" }, { id: "p", role: "pick" }]).id, "p");
  assert.equal(rules.chooseBannerLogo([]), null);
});

test("mega menu insertion goes directly above the first public store", () => {
  const items = [{ title: "Bishop Fire Department" }, { title: "Ripon Fire District" }, { title: "FN Simple Merch" }, { title: "SF City Gear" }];
  assert.equal(rules.megaMenuInsertIndex(items), 2);
  assert.equal(rules.megaMenuInsertIndex([{ title: "Only Dept" }]), 1);
});

test("alphabetical insertion for Helium department lists", () => {
  const list = ["Alameda City FD", "Bishop Fire Department", "Tracy Fire", "West Plainfield Fire"];
  assert.equal(rules.alphabeticalInsertIndex(list, "Vacaville Fire Department"), 3);
  assert.equal(rules.alphabeticalInsertIndex(list, "Aardvark FD"), 0);
  assert.equal(rules.alphabeticalInsertIndex(list, "Zzz"), 4);
});

test("expandProduct: a decoration method with no codes is an error, not a plain stock item", () => {
  const r = require("../onboardingRules");
  const base = { brand: "Next Level", styleNumber: "NL3600", colors: ["Navy"], sizes: ["S"], fulfillment: "One Week Item" };
  const printed = r.expandProduct({ ...base, decorationMethod: "print", decorationCodes: "" }, { departmentCode: "PIN" });
  assert.equal(printed.ok, false);
  assert.match(printed.errors.join(" "), /no decoration codes/);
  // No method and no codes is still the undecorated stock item it always was.
  const plain = r.expandProduct({ ...base, decorationMethod: "", decorationCodes: "" }, { departmentCode: "PIN" });
  assert.equal(plain.ok, true);
});

test("size ranges expand to every size in between, in the store's order", () => {
  const r = require("../onboardingRules");
  assert.deepEqual(r.expandSizeRange("S-3XL"), ["S", "M", "L", "XL", "2XL", "3XL"]);
  assert.deepEqual(r.expandSizeRange("XS–5XL"), ["XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL"]);
  assert.deepEqual(r.expandSizeRange("s to xxl"), ["S", "M", "L", "XL", "2XL"]);
  assert.deepEqual(r.expandSizeRange("LT-4XLT"), ["LT", "XLT", "2XLT", "3XLT", "4XLT"]);
  assert.deepEqual(r.expandSizeRange("28-34"), ["28", "30", "32", "34"]);
  assert.deepEqual(r.expandSizeRange("29-31"), ["29", "30", "31"]);
  // On a hat, S-M and L-XL are the hat sizes, not ranges.
  assert.deepEqual(r.expandSizeRange("S-M", { hat: true }), ["S-M"]);
  // Not a range, or a range the rules cannot read: unchanged, for normalizeSize to judge.
  assert.deepEqual(r.expandSizeRange("7 1/8"), ["7 1/8"]);
  assert.deepEqual(r.expandSizeRange("3XL-S"), ["3XL-S"]);

  const polo = r.expandProduct({ brand: "5.11", styleNumber: "71049", type: "Polo", colors: ["Navy"], sizes: ["S-3XL"], fulfillment: "One Week Item" }, { departmentCode: "PIN" });
  assert.equal(polo.ok, true, polo.errors.join("; "));
  assert.deepEqual(polo.product.sizes, ["S", "M", "L", "XL", "2XL", "3XL"]);
  const hat = r.expandProduct({ brand: "Richardson", styleNumber: "R585", type: "Hat", colors: ["Navy"], sizes: ["S-M", "L-XL"], decorationCodes: "E01", fulfillment: "One Week Item" }, { departmentCode: "PIN" });
  assert.deepEqual(hat.product.sizes, ["S/M", "L/XL"]);
});

test("hat fits stay S/M and L/XL however they are written and whatever the type says", () => {
  const r = require("../onboardingRules");
  for (const type of ["Hats", "Caps", "Ball Caps", "Flexfit", ""]) {
    const e = r.expandProduct({ brand: "Richardson", styleNumber: "R585", type, colors: ["Navy"], sizes: ["S – M", "L to XL"], decorationCodes: "E01", fulfillment: "One Week Item" }, { departmentCode: "PIN" });
    assert.deepEqual(e.product.sizes, ["S/M", "L/XL"], `type "${type}"`);
  }
  assert.deepEqual(r.expandSizeRange("S-XL"), ["S", "M", "L", "XL"], "a real range is still a range");
});

/* ---------------------------------------------------------------------------
   Another logo on this garment → Styles (rules.logoStyles)
   ------------------------------------------------------------------------- */

const TEE = {
  brand: "Next Level",
  styleNumber: "NL3600",
  type: "T-shirt",
  colors: ["Navy"],
  sizes: ["S", "M"],
  decorationMethod: "print",
  decorationCodes: "F01/B01",
  fulfillment: "One Week Item",
  logoMap: { F01: "logo-a", B01: "logo-back" }
};

test("another logo on the front is Style 2 of the SAME product: F01 becomes F02, the back stays", () => {
  const setup = rules.logoStyles({ ...TEE, otherLogos: [{ logo: "logo-b" }] });
  assert.deepEqual(setup.errors, []);
  assert.deepEqual(setup.styles.map((s) => s.decorationCodes), ["F01/B01", "F02/B01"]);
  assert.ok(setup.styles.every((s) => s.source === rules.OTHER_LOGO_SOURCE));
  assert.deepEqual(setup.logoMap, { F01: "logo-a", B01: "logo-back", F02: "logo-b" });

  const expanded = rules.expandProduct({ ...TEE, styles: setup.styles, logoMap: setup.logoMap }, { departmentCode: "VAC" });
  assert.equal(expanded.ok, true, expanded.errors.join(" "));
  assert.deepEqual(expanded.options.map((o) => o.name), [rules.OPTION_COLOR, rules.OPTION_SIZE, rules.OPTION_STYLE]);
  assert.deepEqual(expanded.options[2].values, ["Style 1", "Style 2"]);
  assert.deepEqual(expanded.variants.map((v) => v.sku), [
    "NL3600-S-NVY-VAC-F01/B01",
    "NL3600-S-NVY-VAC-F02/B01",
    "NL3600-M-NVY-VAC-F01/B01",
    "NL3600-M-NVY-VAC-F02/B01"
  ]);
});

test("any Style takes the name shoppers pick it by; an empty one is still Style N", () => {
  const setup = rules.logoStyles({ ...TEE, firstStyleName: "Department Crest", otherLogos: [{ logo: "logo-b", name: "Engine 61" }, { logo: "logo-c" }] });
  assert.deepEqual(setup.errors, []);
  assert.deepEqual(setup.styles.map((s) => [s.name, s.decorationCodes]), [["Department Crest", "F01/B01"], ["Engine 61", "F02/B01"], [undefined, "F03/B01"]]);
  const expanded = rules.expandProduct({ ...TEE, styles: setup.styles, logoMap: setup.logoMap }, { departmentCode: "VAC" });
  assert.equal(expanded.ok, true, expanded.errors.join(" "));
  assert.deepEqual(expanded.options[2].values, ["Department Crest", "Engine 61", "Style 3"]);
  assert.deepEqual(expanded.variants.slice(0, 3).map((v) => v.sku), ["NL3600-S-NVY-VAC-F01/B01", "NL3600-S-NVY-VAC-F02/B01", "NL3600-S-NVY-VAC-F03/B01"]);

  // Only the other logos named: the row's own logos stay Style 1.
  const some = rules.logoStyles({ ...TEE, otherLogos: [{ logo: "logo-b", name: "Engine 61" }] });
  assert.deepEqual(some.styles.map((s) => s.name), [undefined, "Engine 61"]);

  // Two Styles cannot share a name, typed or numbered, whatever its capitals.
  const twice = rules.logoStyles({ ...TEE, firstStyleName: "Crest", otherLogos: [{ logo: "logo-b", name: "crest" }] });
  assert.match(twice.errors.join(" "), /"crest" is already the name of a Style/);
  const numbered = rules.logoStyles({ ...TEE, otherLogos: [{ logo: "logo-b", name: "Style 1" }] });
  assert.match(numbered.errors.join(" "), /"Style 1" is already the name of a Style/);
  const same = rules.logoStyles({ ...TEE, firstStyleName: "Crest", otherLogos: [{ logo: "logo-a", name: "Again" }] });
  assert.match(same.errors.join(" "), /same logo on the front as Crest/);

  // With no other logo the name is not used: one logo is not a Style.
  assert.deepEqual(rules.logoStyles({ ...TEE, firstStyleName: "Crest", otherLogos: [] }).styles, []);
});

test("another logo goes where it is put; a third logo takes the next free number", () => {
  const back = rules.logoStyles({ ...TEE, otherLogos: [{ logo: "logo-b", spot: "B" }] });
  assert.deepEqual(back.styles.map((s) => s.decorationCodes), ["F01/B01", "F01/B02"]);
  assert.equal(back.logoMap.B02, "logo-b");

  const three = rules.logoStyles({ ...TEE, otherLogos: [{ logo: "logo-b" }, { logo: "logo-c" }] });
  assert.deepEqual(three.styles.map((s) => s.decorationCodes), ["F01/B01", "F02/B01", "F03/B01"]);

  // A code the row already uses is never handed out twice.
  const typedF02 = rules.logoStyles({ ...TEE, decorationCodes: "F01/F02", logoMap: {}, otherLogos: [{ logo: "logo-b" }] });
  assert.deepEqual(typedF02.styles.map((s) => s.decorationCodes), ["F01/F02", "F02/F03"]);

  // No front logo: the row's first spot.
  const backOnly = rules.logoStyles({ ...TEE, decorationCodes: "B01", otherLogos: [{ logo: "logo-b" }] });
  assert.deepEqual(backOnly.styles.map((s) => s.decorationCodes), ["B01", "B02"]);
});

test("an embroidered other logo keeps the spot of the one it replaces", () => {
  const hat = rules.logoStyles({
    type: "Hat",
    decorationMethod: "embroidery",
    decorationCodes: "E01/E02",
    placements: { E01: "F", E02: "B" },
    logoMap: { E01: "logo-a" },
    otherLogos: [{ logo: "logo-b" }]
  });
  assert.deepEqual(hat.errors, []);
  assert.deepEqual(hat.styles.map((s) => s.decorationCodes), ["E01/E02", "E03/E02"], "garment order: the swapped front code leads, the back follows");
  assert.equal(hat.placements.E03, "F", "drawn on the front, like E01");
  assert.equal(hat.logoMap.E03, "logo-b");

  // A Class B shirt's unplaced E01 is the left shoulder (onboardingMockups).
  const classB = rules.logoStyles({ type: "Class B", classB: true, decorationCodes: "E01", otherLogos: [{ logo: "logo-b", spot: "LS" }] });
  assert.deepEqual(classB.errors, []);
  assert.deepEqual(classB.styles.map((s) => s.decorationCodes), ["E01", "E02"]);
  assert.equal(classB.placements.E02, "LS", "not the right shoulder an unplaced E02 would get");
});

test("removing the other logos drops the Styles they made, and nothing typed by hand", () => {
  const made = rules.logoStyles({ ...TEE, otherLogos: [{ logo: "logo-b" }, { logo: "logo-c" }] });
  const saved = { ...TEE, styles: made.styles, logoMap: made.logoMap, placements: made.placements };

  const one = rules.logoStyles({ ...saved, otherLogos: [{ logo: "logo-c" }] });
  assert.deepEqual(one.styles.map((s) => s.decorationCodes), ["F01/B01", "F02/B01"]);
  assert.deepEqual(one.logoMap, { F01: "logo-a", B01: "logo-back", F02: "logo-c" }, "F03 is gone, F02 is the remaining logo");

  const none = rules.logoStyles({ ...saved, otherLogos: [] });
  assert.deepEqual(none.styles, []);
  assert.deepEqual(none.logoMap, { F01: "logo-a", B01: "logo-back" }, "the codes the other logos made are gone");
  // The console sends the row back without those Styles; the stored row knows them.
  const echoed = rules.logoStyles({ ...saved, styles: [], otherLogos: [] }, { previous: saved });
  assert.deepEqual(echoed.logoMap, { F01: "logo-a", B01: "logo-back" });

  const typed = [{ decorationCodes: "F01/B01" }, { decorationCodes: "F02/B01" }];
  assert.deepEqual(rules.logoStyles({ ...TEE, styles: typed, otherLogos: [] }).styles, typed);
});

/* Dan, Sacramento, 2026-12-01: a hoodie made before the agent sells its logos
   as Styles named after them, and the agent would not add another. */
test("a row with Styles of its own takes another logo after them, and keeps their names", () => {
  const styles = [
    { name: "SAC Fire (Embroidery)", decorationCodes: "E01" },
    { name: "SFD Scramble (Embroidery)", decorationCodes: "E10" },
    { name: "Battalion 2 (Embroidery)", decorationCodes: "E02" }
  ];
  const row = { ...TEE, decorationMethod: "embroidery", decorationCodes: "E01", styles, logoMap: {}, placements: { E01: "F", E10: "F", E02: "F" } };
  const made = rules.logoStyles({ ...row, otherLogos: [{ logo: "logo-new", spot: "F", name: "Station 8 (Embroidery)" }] });
  assert.deepEqual(made.errors, []);
  assert.deepEqual(made.styles.slice(0, 3), styles, "the Styles already there are untouched");
  assert.deepEqual(made.styles[3], { name: "Station 8 (Embroidery)", decorationCodes: "E03", source: "other-logo" }, "the next free E code, not E02 or E10");
  assert.equal(made.logoMap.E03, "logo-new");
  assert.equal(made.placements.E03, "F");
  assert.deepEqual(made.otherLogos, [{ logo: "logo-new", spot: "F", name: "Station 8 (Embroidery)" }]);

  const expanded = rules.expandProduct({ ...row, styles: made.styles, logoMap: made.logoMap, placements: made.placements }, { departmentCode: "VAC" });
  assert.equal(expanded.ok, true, expanded.errors.join(" "));
  assert.deepEqual(expanded.options[2].values, ["SAC Fire (Embroidery)", "SFD Scramble (Embroidery)", "Battalion 2 (Embroidery)", "Station 8 (Embroidery)"]);
  assert.ok(expanded.variants.some((v) => v.style === "Station 8 (Embroidery)" && /-VAC-E03$/.test(v.sku)));

  // Removing the other logo leaves the row as it was.
  const back = rules.logoStyles({ ...row, styles: made.styles, logoMap: made.logoMap, placements: made.placements, otherLogos: [] });
  assert.deepEqual(back.styles, styles);
  assert.equal("E03" in back.logoMap, false);

  // Styles typed as codes, never named, are numbered on.
  const typed = rules.logoStyles({ ...TEE, styles: [{ decorationCodes: "F01/B01" }, { decorationCodes: "F02/B01" }], otherLogos: [{ logo: "logo-b" }] });
  assert.deepEqual(typed.errors, []);
  assert.deepEqual(typed.styles.map((s) => s.decorationCodes), ["F01/B01", "F02/B01", "F03/B01"]);

  const twice = rules.expandProduct({ ...row, styles: [styles[0], { name: "sac fire (embroidery)", decorationCodes: "E02" }] }, { departmentCode: "VAC" });
  assert.match(twice.errors.join(" "), /Two Styles are named/);
  assert.equal(rules.mockupFileName({ departmentCode: "SAC", styleNumber: "CT100617", colorCode: "NVY", style: "Station 8 (Embroidery)", face: "front" }), "SAC_CT100617_NVY_Station8Embroidery_FRONT.png");
});

test("an other logo that cannot be built says why on the row", () => {
  const errors = (product) => rules.logoStyles({ ...TEE, ...product }).errors.join(" | ");
  assert.match(errors({ otherLogos: [{ logo: "" }] }), /Style 2: pick which logo goes on the front/);
  assert.match(errors({ otherLogos: [{ logo: "logo-a" }] }), /Style 2 puts the same logo on the front as Style 1/);
  assert.match(errors({ otherLogos: [{ logo: "logo-b" }, { logo: "logo-b" }] }), /Style 3 is the same logo on the front as Style 2/);
  assert.match(errors({ otherLogos: [{ logo: "logo-b", spot: "RS" }] }), /Style 2: nothing is ticked on the right sleeve/);
  assert.match(errors({ decorationCodes: "", otherLogos: [{ logo: "logo-b" }] }), /Tick where the logo goes/);
  const named = [{ name: "Crest (Print)", decorationCodes: "F01" }, { name: "Maltese (Print)", decorationCodes: "F02" }];
  assert.match(errors({ styles: named, otherLogos: [{ logo: "logo-b" }] }), /Style 3: give this logo the name shoppers will pick it by/);
  assert.match(errors({ styles: named, otherLogos: [{ logo: "logo-b", name: "maltese (print)" }] }), /"maltese \(print\)" is already the name of a Style/);
  const many = Array.from({ length: rules.OTHER_LOGOS_MAX + 1 }, (_, i) => ({ logo: `logo-${i}` }));
  assert.match(errors({ otherLogos: many }), new RegExp(`at most ${rules.OTHER_LOGOS_MAX} other logos \\(Style 2 to Style ${rules.OTHER_LOGOS_MAX + 1}\\)\\. Remove 1\\.`));
  assert.deepEqual(rules.logoStyles({ ...TEE }).errors, [], "no other logo, nothing to say");
});

test("a product takes OTHER_LOGOS_MAX other logos, each the next Style with its own front code", () => {
  // Santa Cruz City FD's hat needed 6 (2026-11-18); the cap started at 5.
  // Dan had 35 on one product on 2026-12-09; the cap was 20.
  assert.equal(rules.OTHER_LOGOS_MAX, 50);
  const last = rules.OTHER_LOGOS_MAX + 1;
  const all = Array.from({ length: rules.OTHER_LOGOS_MAX }, (_, i) => ({ logo: `logo-${i}` }));
  const made = rules.logoStyles({ ...TEE, otherLogos: all });
  assert.deepEqual(made.errors, []);
  assert.equal(made.styles.length, last);
  assert.deepEqual(made.styles.slice(0, 3).map((s) => s.decorationCodes), ["F01/B01", "F02/B01", "F03/B01"]);
  assert.equal(made.styles[last - 1].decorationCodes, `F${last}/B01`);
  assert.equal(made.logoMap[`F${last}`], `logo-${rules.OTHER_LOGOS_MAX - 1}`);

  // Through to the product: a Style option value per logo, a SKU per size × Style.
  const spec = rules.expandProduct({ ...TEE, styles: made.styles, logoMap: made.logoMap }, { departmentCode: "VAC" });
  assert.equal(spec.ok, true, spec.errors.join(" | "));
  assert.equal(spec.options[2].name, rules.OPTION_STYLE);
  assert.equal(spec.options[2].values.length, last);
  assert.equal(spec.options[2].values[last - 1], `Style ${last}`);
  assert.equal(spec.variants.length, TEE.sizes.length * last);
  assert.equal(spec.variants[spec.variants.length - 1].sku, `NL3600-M-NVY-VAC-F${last}/B01`);
});

test("a row that needs more variants than Shopify allows says so on save, not at the build", () => {
  const styles = Array.from({ length: 21 }, (_, i) => ({ decorationCodes: `F${String(i + 1).padStart(2, "0")}/B01` }));
  const sizes = Array.from({ length: 57 }, (_, i) => String(i)); // 0–56, every numeric size there is
  const spec = rules.expandProduct({ ...TEE, colors: ["Navy", "Black"], sizes, styles }, { departmentCode: "VAC" });
  assert.equal(spec.ok, false);
  assert.match(spec.errors.join(" | "), new RegExp(`^2394 variants \\(2 colors × 57 sizes × 21 Styles\\) is more than the ${rules.SHOPIFY_MAX_VARIANTS} Shopify allows on one product`));
  assert.equal(rules.SHOPIFY_MAX_VARIANTS, require("../shopify").MAX_VARIANTS, "the build's own cap");

  const fits = rules.expandProduct({ ...TEE, colors: ["Navy"], sizes, styles }, { departmentCode: "VAC" });
  assert.equal(fits.ok, true, fits.errors.join(" | "));
  assert.equal(fits.variants.length, 1197);
});

test("an embroidered front with a printed back keeps garment order in every Style", () => {
  const crew = { ...TEE, decorationMethod: "embroidery", decorationCodes: "E01/B01", placements: { E01: "F" }, logoMap: { E01: "logo-a", B01: "logo-back" } };
  const made = rules.logoStyles({ ...crew, otherLogos: [{ logo: "logo-b" }] });
  assert.deepEqual(made.errors, []);
  assert.deepEqual(made.styles.map((s) => s.decorationCodes), ["E01/B01", "E02/B01"]);
  assert.equal(made.placements.E02, "F");
  const spec = rules.expandProduct({ ...crew, styles: made.styles, logoMap: made.logoMap, placements: made.placements }, { departmentCode: "VAC" });
  assert.equal(spec.ok, true, spec.errors.join(" | "));
  assert.deepEqual(spec.variants.slice(0, 2).map((v) => v.sku), ["NL3600-S-NVY-VAC-E01/B01", "NL3600-S-NVY-VAC-E02/B01"]);
});

/* Dan, 2026-12-02: "if I could be able to choose the E code example E43 that
   would be amazing". Sacramento numbers its logos itself; the new one on the
   hoodie is E43, and the agent had given it the next free code, E07. */
test("another logo takes the code typed for it, and the counter never hands that code to a different logo", () => {
  const row = {
    styles: [{ name: "SAC Fire (Embroidery)", decorationCodes: "E01" }, { name: "Station 6 (Embroidery)", decorationCodes: "E06" }],
    placements: { E01: "F", E06: "F" },
    otherLogos: [
      { logo: "auto.png", spot: "F", name: "Station 2 (Embroidery)" },
      { logo: "broderick.png", spot: "F", name: "Broderick (Embroidery)", code: "e02" }
    ]
  };
  const made = rules.logoStyles(row);
  assert.deepEqual(made.errors, []);
  assert.deepEqual(made.styles.slice(2).map((s) => [s.name, s.decorationCodes]), [["Station 2 (Embroidery)", "E03"], ["Broderick (Embroidery)", "E02"]]);
  assert.deepEqual([made.logoMap.E02, made.placements.E02, made.otherLogos[1].code], ["broderick.png", "F", "E02"]);

  const picked = rules.logoStyles({ ...row, otherLogos: [{ logo: "broderick.png", spot: "F", name: "Broderick (Embroidery)", code: "E43" }] });
  assert.deepEqual(picked.styles[2], { name: "Broderick (Embroidery)", decorationCodes: "E43", source: rules.OTHER_LOGO_SOURCE });

  const taken = rules.logoStyles({ ...row, otherLogos: [{ logo: "broderick.png", spot: "F", name: "Broderick (Embroidery)", code: "E06" }] });
  assert.match(taken.errors.join(" "), /E06 is already the code of another logo on this product/);
  const wrong = rules.logoStyles({ ...row, otherLogos: [{ logo: "broderick.png", spot: "F", name: "Broderick (Embroidery)", code: "F43" }] });
  assert.match(wrong.errors.join(" "), /"F43" cannot be this logo's code\. On the front here it is E and two digits/);
});
