/*
 * Department Onboarding Agent — product mockups (Build Spec §5) and the
 * collection banner (§6.3).
 *
 *   §5  2000 × 2000, a FRONT and a BACK image for every product, every colour
 *       and every Style; front decoration on the left chest, back decoration
 *       on the back; print artwork from the Omni Printer copies, embroidery
 *       artwork from the Printed Image proof; pants ship a stock image with
 *       no decoration; file names like VAC_NL3600_NVY_Style1_FRONT.png.
 *   §6.3 banner 3584 × 2048 with the chosen logo (rules.chooseBannerLogo).
 *
 * Where the model is and is not used:
 *   • the decorated render is ONE model call per face (productImages.js);
 *   • an optional vision check reads the render back against the artwork;
 *   • everything else — base normalisation, sizing, file names, placement
 *     labels, the banner — is deterministic sharp work and rules.
 *
 * Every model call goes through `renderers`, which tests replace with fakes
 * (setRenderers). Nothing here throws on a missing integration: a face that
 * cannot be rendered ships the blank with a `path` and a warning, so one bad
 * image never sinks a product build.
 */

const sharp = require("sharp");
const rules = require("./onboardingRules");
const { frameGarment } = require("./garmentFrame");

const MOCKUP_SIZE = Number(process.env.ONBOARDING_MOCKUP_SIZE) || rules.MOCKUP_SIZE;
const BANNER = { width: rules.BANNER_WIDTH, height: rules.BANNER_HEIGHT };

// The renderer's placement wording and artwork preparation were tuned with
// 1024 px bases (blanks.CANVAS, ai.renderGarment), so the model always sees
// the garment at that scale; only the OUTPUT is asked for at MOCKUP_SIZE.
const MODEL_INPUT_SIZE = 1024;

// Vector inputs (SVG, PDF) are rasterised at this density so a small logo
// still has enough pixels to be resized down cleanly.
const VECTOR_DENSITY = 300;

// Banner layout: Dan's live banners are one logo centred on a plain ground.
// The logo fills at most this much of the canvas so it never touches an edge.
const BANNER_LOGO_MAX_HEIGHT = 0.62;
const BANNER_LOGO_MAX_WIDTH = 0.45;

const CLASS_B_WARNING = "Class B mockup must be checked against the policy (button swaps, patch shoulders)";
const UPSCALED_WARNING = "rendered at 1024 and upscaled";

/* ---------------------------------------------------------------------------
   Injectable model calls
   ------------------------------------------------------------------------- */

// Required lazily so loading this module never touches the OpenAI, Azure or
// blob clients — tests and the rules-only paths must run with no keys set.
function defaultRenderers() {
  return {
    renderFaceImage: (...args) => require("./productImages").renderFaceImage(...args),
    deriveBackBlank: (...args) => require("./productImages").deriveBackBlank(...args),
    generateBlankGarment: (...args) => require("./ai").generateBlankGarment(...args),
    findSupplierBlank: (...args) => require("./blanks").findSupplierBlank(...args),
    findSupplierBack: (...args) => require("./blanks").findSupplierBack(...args),
    reason: (...args) => require("./azureOpenai").reason(...args)
  };
}

let renderers = null;

/** Replace any of the model calls (tests). Missing keys keep the real module. */
function setRenderers(overrides) {
  renderers = { ...defaultRenderers(), ...(overrides || {}) };
  return renderers;
}

function getRenderers() {
  if (!renderers) renderers = defaultRenderers();
  return renderers;
}

/* ---------------------------------------------------------------------------
   Image plumbing
   ------------------------------------------------------------------------- */

function startsWithAscii(buffer, text, offset = 0) {
  return buffer.length >= offset + text.length && buffer.toString("ascii", offset, offset + text.length) === text;
}

// ISO base media brands that mean HEIC/HEIF (HEVC-coded). sharp's prebuilt
// libheif only decodes AVIF, so these have to be refused with a message Dan
// can act on rather than "unsupported image format".
const HEIC_BRANDS = ["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"];

function sniffFormat(buffer, mimetype = "") {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return "empty";
  if (startsWithAscii(buffer, "%PDF")) return "pdf";
  if (startsWithAscii(buffer, "ftyp", 4)) {
    const brand = buffer.toString("ascii", 8, 12).toLowerCase();
    if (HEIC_BRANDS.includes(brand)) return "heic";
  }
  const head = buffer.toString("utf8", 0, Math.min(buffer.length, 512)).trimStart();
  if (/^(<\?xml|<svg|<!doctype svg)/i.test(head) || /svg/i.test(mimetype)) return "svg";
  if (/heic|heif/i.test(mimetype)) return "heic";
  return "raster";
}

function describeUnsupported(kind) {
  if (kind === "heic") return "HEIC/HEIF photos are not supported — export the photo as JPEG or PNG and upload that.";
  if (kind === "empty") return "The image file is empty.";
  return "";
}

/*
 * Open any accepted input as a sharp pipeline. PDF goes through sharp's
 * density option (first page); when this sharp build has no PDF decoder the
 * error names the fix instead of "unsupported image format".
 */
function openImage(buffer, { mimetype = "" } = {}) {
  const kind = sniffFormat(buffer, mimetype);
  const unsupported = describeUnsupported(kind);
  if (unsupported) throw new Error(unsupported);
  const options = kind === "svg" || kind === "pdf" ? { density: VECTOR_DENSITY, pages: 1 } : {};
  return { kind, pipeline: sharp(buffer, options) };
}

function rethrowUnreadable(error, kind) {
  if (kind === "pdf") {
    throw new Error(`The PDF could not be rasterised (${error.message}). Export the first page as PNG or SVG and upload that.`);
  }
  throw new Error(`The image could not be read (${error.message}). Upload a JPEG, PNG, WEBP or SVG.`);
}

/**
 * A blank garment photo on a size × size white canvas: EXIF-rotated, resized
 * to fit, alpha flattened onto white, letterboxed with white. Same treatment
 * as blanks.normalizeBase but parametric, because the model input is 1024
 * while stock faces ship at MOCKUP_SIZE straight from the photo.
 */
async function normalizeBlank(buffer, { size = MODEL_INPUT_SIZE, mimetype = "" } = {}) {
  const { kind, pipeline } = openImage(buffer, { mimetype });
  let flat;
  try {
    flat = await pipeline.rotate().flatten({ background: "#ffffff" }).png().toBuffer();
  } catch (error) {
    rethrowUnreadable(error, kind);
  }
  return frameGarment(flat, size);
}


/** Final output sizing: contain on a white size × size canvas, PNG. */
async function toSquare(buffer, size) {
  return sharp(buffer)
    .resize({ width: size, height: size, fit: "contain", background: "#ffffff", kernel: "lanczos3" })
    .flatten({ background: "#ffffff" })
    .png()
    .toBuffer();
}

/* ---------------------------------------------------------------------------
   Decoration plan — pure
   ------------------------------------------------------------------------- */

// Labels are the placement vocabulary productImages.js already speaks
// (placements.js labels, lowercased into the prompt); tiers are the size
// tiers of the decoration reference table.
const TIER_SMALL = "Small";
const TIER_STANDARD = "Standard";
const TIER_LARGE = "Large / Full Back";

function isHeadwear(product) {
  const text = `${product.type || ""} ${product.title || ""}`;
  return /\b(hat|cap|caps|beanie|beanies|visor|headwear|trucker|snapback)\b/i.test(text);
}

/*
 * Legwear has no chest. Told "front left chest" on shorts the model guessed —
 * the same crest landed high on the thigh in one render and by the hem in the
 * next. Shorts wear their mark low on the wearer's left leg (the house
 * convention, mockup.js), pants on the left thigh. "Shorts" only in the
 * plural: a "Short Sleeve Shirt" is a top.
 */
function frontMark(code, product) {
  const text = `${product.type || ""} ${product.title || ""}`;
  if (/\bshorts\b/i.test(text)) return { code, label: "Lower left leg", tier: TIER_SMALL, face: "front" };
  if (/\b(pants|trousers|sweatpants|joggers)\b/i.test(text)) return { code, label: "Left thigh", tier: TIER_SMALL, face: "front" };
  return { code, label: "Front left chest", tier: TIER_SMALL, face: "front" };
}

/*
 * Spec §5 lists "Class B" as a product type of its own, next to "pants", so a
 * row typed exactly "Class B" is the shirt; "Class B uniform pants" is not.
 */
function isClassBShirt(product) {
  if (!product || !product.classB) return false;
  const type = String(product.type || "").trim();
  return /shirt/i.test(type) || /^class\s*b$/i.test(type);
}

/*
 * Where one decoration code sits and how big it is.
 *
 *   F##  front print          → front left chest, chest-crest size (§5)
 *   B##  back print           → centre back, full back
 *   RS## / LS##  sleeve print → that sleeve, small
 *   E##  embroidery           → hats: front panel, cap scale
 *                               Class B shirts: E01 left sleeve, E02 right
 *                               sleeve (shoulder patches — an assumption the
 *                               policy review must confirm)
 *                               everything else: front left chest
 */
function placeDecoration(parsed, product) {
  const { code, prefix, number } = parsed;
  if (prefix === "F") return frontMark(code, product);
  if (prefix === "B") return { code, label: "Center back", tier: TIER_LARGE, face: "back" };
  if (prefix === "RS") return { code, label: "Right sleeve", tier: TIER_SMALL, face: "front" };
  if (prefix === "LS") return { code, label: "Left sleeve", tier: TIER_SMALL, face: "front" };
  // E## / P##: where the operator ticked it on the row wins (product.placements
  // maps E01 → "F" | "B" | "RS" | "LS"). Without this a ticked Back or sleeve
  // embroidery was drawn on the front chest, and Class B sleeves came out
  // swapped against the logos picked for them.
  const ticked = product?.placements && typeof product.placements === "object" ? product.placements[code] : "";
  if (ticked === "B") return { code, label: "Center back", tier: isHeadwear(product) ? TIER_SMALL : TIER_LARGE, face: "back" };
  if (ticked === "RS") return { code, label: "Right sleeve", tier: TIER_SMALL, face: "front" };
  if (ticked === "LS") return { code, label: "Left sleeve", tier: TIER_SMALL, face: "front" };
  if (ticked === "F") {
    if (isHeadwear(product)) return { code, label: "Front center", tier: TIER_STANDARD, face: "front" };
    return frontMark(code, product);
  }
  if (isHeadwear(product)) return { code, label: "Front center", tier: TIER_STANDARD, face: "front" };
  if (isClassBShirt(product)) {
    if (number === 1) return { code, label: "Left sleeve", tier: TIER_SMALL, face: "front" };
    if (number === 2) return { code, label: "Right sleeve", tier: TIER_SMALL, face: "front" };
  }
  return frontMark(code, product);
}

function planCodes(codes, product) {
  const front = [];
  const back = [];
  for (const raw of codes || []) {
    const parsed = rules.parseDecorationCode(raw);
    if (parsed.error) continue;
    const placed = placeDecoration(parsed, product);
    const bucket = placed.face === "back" ? back : front;
    if (bucket.some((d) => d.code === placed.code)) continue;
    // Each mark carries its own method: an item may embroider the front and
    // print the back, so the face, not the product, decides the finish.
    bucket.push({ code: placed.code, label: placed.label, tier: placed.tier, method: parsed.method });
  }
  return { front, back };
}

/*
 * The product's Styles as the rules see them: expandProduct output
 * ({ name, decorationCodes: [] }) or a raw row ({ decorationCodes: "F01/B01" }).
 * A single set-up has style null (no Style option, no Style in the file name).
 */
function normalizedStyles(product) {
  const list = Array.isArray(product.styles) && product.styles.length
    ? product.styles
    : [{ decorationCodes: product.decorationCodes }];
  return list.map((style, index) => {
    const codes = rules.normalizeDecorations(style.decorationCodes).codes;
    const name = style.name || (list.length > 1 ? rules.styleName(index + 1) : null);
    return { style: name, codes };
  });
}

/** Per-Style plan: [{ style, codes, front: [...], back: [...] }]. */
function stylePlans(product) {
  return normalizedStyles(product).map(({ style, codes }) => ({ style, codes, ...planCodes(codes, product) }));
}

/**
 * The union of every decoration on the product, by face. Pass `codes` to
 * plan an arbitrary list against the product's type instead.
 */
function decorationPlan(product, codes = null) {
  if (Array.isArray(codes)) return planCodes(codes, product);
  const all = [];
  for (const { codes: styleCodes } of normalizedStyles(product)) {
    for (const code of styleCodes) if (!all.includes(code)) all.push(code);
  }
  return planCodes(all, product);
}

/* ---------------------------------------------------------------------------
   Product mockups
   ------------------------------------------------------------------------- */

function colorEntries(product) {
  return (product.colors || [])
    .map((c) => (typeof c === "string" ? { name: c } : c || {}))
    .filter((c) => c.name)
    .map((c) => {
      const resolved = c.code ? { code: String(c.code).toUpperCase() } : rules.resolveColorCode(c.name);
      return { name: String(c.name), code: resolved.code || null };
    });
}

// Blank photos are keyed by the colour name Dan typed; match the way the
// colour list does so "Midnight navy" still finds "Midnight Navy".
function photosFor(blankPhotos, colorName) {
  if (!blankPhotos) return {};
  if (blankPhotos[colorName]) return blankPhotos[colorName];
  const want = rules.normalizeColorName(colorName);
  for (const [key, value] of Object.entries(blankPhotos)) {
    if (rules.normalizeColorName(key) === want) return value || {};
  }
  return {};
}

function artworkFor(artwork, code) {
  if (!artwork) return null;
  if (artwork[code]) return artwork[code];
  const want = String(code).toUpperCase();
  for (const [key, value] of Object.entries(artwork)) {
    if (String(key).toUpperCase() === want) return value;
  }
  return null;
}

/*
 * What the blank is, for the model that has to draw it. The row's title names
 * the garment better than its type — "Carhartt Rain Defender 1/4 Zip" is not
 * just "a Hoodie" — and the supplier search returns the maker's description
 * of the style even when every photo it found was refused. Ripon's CT100617
 * came out as a plain pullover hoodie because neither reached the generator:
 * it was told "a Hoodie", a style number the image model has never seen, and
 * nothing else.
 */
function blankDescription(product) {
  const type = String(product.type || "").trim();
  const title = String(product.title || "").trim();
  if (!title) return `a ${type || "garment"}`;
  if (!type || title.toLowerCase().includes(type.toLowerCase())) return `a ${title}`;
  return `a ${title} ${type.toLowerCase()}`;
}

/* `specs` holds the supplier search's description of the style per colour
   (defaultSupplierLookup fills it); the fallback is only ever reached after
   that search ran for the same colour. */
function defaultGenerateBlank(product, specs = null, log = null) {
  return ({ face, color }) =>
    getRenderers().generateBlankGarment({
      productPrompt: blankDescription(product),
      garmentColor: color,
      brandStyle: [product.brand, product.styleNumber].filter(Boolean).join(" "),
      spec: (specs && specs.get(color)) || "",
      imageGuidance: "",
      face,
      onLog: log ? (message) => log(`${color}: ${face} blank: ${message}`) : undefined
    });
}

function defaultDeriveBack(product, log = null) {
  return ({ frontBuffer, color }) =>
    getRenderers().deriveBackBlank({
      frontBuffer,
      productType: product.type || "garment",
      color,
      onLog: log ? (message) => log(`${color}: back blank: ${message}`) : undefined
    });
}

function supplierQuery(product, color) {
  return {
    vendor: product.brand || "",
    brandStyle: product.styleNumber || "",
    garmentColor: color,
    productType: product.type || "",
    productLabel: product.title || ""
  };
}

/* What a supplier lookup hands resolveBases. A photo an operator uploaded on
   another department's row (link book `photoBlob`) is a photograph of the
   real blank but not the supplier's, and the console badge has to say which. */
function asBase(found) {
  if (!found || !found.imageBuffer) return null;
  if (!found.photoBlob) return found.imageBuffer;
  return { buffer: found.imageBuffer, source: "shared", from: (found.photoFrom && found.photoFrom.department) || "" };
}

/* The back of the same supplier garment. Keyed on the front photo the
   supplier lookup just found, so the pair always belongs together. */
function defaultSupplierBackLookup(product, onLog, frontUrls) {
  return async (color) => {
    const frontUrl = frontUrls.get(color);
    if (!frontUrl || !getRenderers().findSupplierBack) return null;
    return asBase(await getRenderers().findSupplierBack(supplierQuery(product, color), { frontUrl, onLog }));
  };
}

function defaultSupplierLookup(product, onLog, frontUrls = null, specs = null) {
  return async (color) => {
    const found = await getRenderers().findSupplierBlank(supplierQuery(product, color), { onLog });
    // The front's identity for the back lookup: its URL, or the uploaded photo's name.
    if (frontUrls && found && (found.imageUrl || found.photoBlob)) frontUrls.set(color, found.imageUrl || found.photoBlob);
    // A search that found no usable photo still describes the style; the
    // drawn fallback for this colour is built from that description.
    if (specs && found && found.spec) specs.set(color, String(found.spec));
    return asBase(found);
  };
}

/*
 * The two bases for one colour, as raw uploads plus their normalised forms.
 * `model` is what the renderer sees (1024); `stock(size)` is the photo itself
 * at output size, so a stock face from a 12 MP photo is not a 1024 upscale.
 */
async function resolveBases({ product, color, photos, supplierLookup, supplierBackLookup, generateBlank, deriveBack, needBack, log }) {
  const base = { front: null, back: null, frontSource: null, backSource: null, warnings: [] };

  const take = async (face, source, getter) => {
    let raw;
    try {
      raw = await getter();
    } catch (error) {
      base.warnings.push(`${face} blank from ${source} failed for ${color}: ${error.message}`);
      return false;
    }
    if (!raw) return false;
    // A getter may name its own source ({ buffer, source, from }); a bare
    // buffer came from `source`.
    const buffer = asBuffer(raw);
    if (!buffer) return false;
    const label = (!Buffer.isBuffer(raw) && raw.source) || source;
    const from = (!Buffer.isBuffer(raw) && raw.from) || "";
    try {
      base[face] = { raw: buffer, model: await normalizeBlank(buffer, { size: MODEL_INPUT_SIZE, mimetype: (!Buffer.isBuffer(raw) && raw.mimetype) || "" }), stockCache: new Map() };
    } catch (error) {
      base.warnings.push(`${face} blank (${label}) for ${color} could not be read: ${error.message}`);
      return false;
    }
    base[`${face}Source`] = label;
    base[`${face}From`] = from;
    log(`${color}: ${face} blank from ${label}${from ? ` (${from})` : ""}`);
    return true;
  };

  const asBuffer = (value) => (Buffer.isBuffer(value) ? value : value && Buffer.isBuffer(value.buffer) ? value.buffer : null);

  (await take("front", "photo", async () => asBuffer(photos.front))) ||
    (supplierLookup && (await take("front", "supplier", async () => supplierLookup(color)))) ||
    (generateBlank && (await take("front", "generated", async () => asBuffer(await generateBlank({ face: "front", color, product })))));

  if (needBack) {
    /* A back made from the front photo is the same garment turned around; a
       back generated from words is a different garment, so it is the last
       resort. */
    (await take("back", "photo", async () => asBuffer(photos.back))) ||
      /* The supplier's own back photo of the same garment, when the front came
         from that supplier. Before this the back was always the image model
         turning the front around — Pine Hollow's navy R112 came back with a
         white mesh the real cap does not have. */
      (supplierBackLookup && (base.frontSource === "supplier" || base.frontSource === "shared") && (await take("back", "supplier", async () => supplierBackLookup(color)))) ||
      (deriveBack && base.front && (await take("back", "derived", async () => asBuffer(await deriveBack({ frontBuffer: base.front.model, color, product }))))) ||
      (generateBlank && (await take("back", "generated", async () => asBuffer(await generateBlank({ face: "back", color, product })))));
  } else if (photos.back) {
    // Undecorated items only get a back image when Dan supplied one.
    await take("back", "photo", async () => asBuffer(photos.back));
  }

  /* A generated blank is an invention, not a photograph of the garment, and
     Part 2 makes the blank photo Dan's to supply. Saying so here is the only
     way it reaches him: the source is otherwise just a word in a log line that
     scrolls past during the build. */
  if (base.backSource === "derived") {
    const frontWords =
      base.frontSource === "photo"
        ? "front photo"
        : base.frontSource === "shared"
          ? `front photo on file${base.frontFrom ? ` from ${base.frontFrom}` : ""}`
          : "supplier's front photo";
    base.warnings.push(
      `${color} back: no back photo was supplied, so the back view was made from the ${frontWords} by the image model. Upload a back photo of the blank and re-run to replace it.`
    );
  }
  for (const face of ["front", "back"]) {
    if (base[`${face}Source`] !== "generated") continue;
    base.warnings.push(
      `${color} ${face}: no blank photo was supplied and no supplier photo was found, so this garment is AI-generated rather than a picture of the real item. Upload a ${face} photo of the blank and re-run to replace it.`
    );
  }
  return base;
}

async function stockImage(faceBase, size) {
  if (!faceBase.stockCache.has(size)) {
    faceBase.stockCache.set(size, await normalizeBlank(faceBase.raw, { size, mimetype: faceBase.raw.mimetype || "" }));
  }
  return faceBase.stockCache.get(size);
}

/**
 * Render every mockup for one product: colours × Styles × {front, back}.
 *
 * Each result: { color, colorCode, style, face, buffer, fileName, path, base,
 * warnings, verified }.
 *   path      "render" | "render-failed" | "stock" | "missing-artwork"
 *   base      "photo" | "supplier" | "derived" (back made from the front
 *             photo) | "generated" | null (no base at all)
 *   buffer    a size × size PNG; null ONLY when a decorated face has no base
 *             at all (no photo, no supplier hit, generation failed) — the
 *             warning says why, and the caller must not upload it.
 *
 * A face with nothing on it ships the blank as "stock" (open item #3: hats
 * and left-chest-only items still get a back image of the blank). Missing
 * artwork for a code ships the blank as "missing-artwork" naming the code.
 * Products with no decoration at all (pants) ship the front stock photo, and
 * a back only when a back photo was supplied.
 */
async function renderProductMockups({
  product,
  departmentCode,
  artwork = {},
  blankPhotos = {},
  supplierLookup,
  supplierBackLookup,
  generateBlank,
  deriveBack,
  onLog,
  /* "Update product": (colorName, styleName) → true for a colour and Style
     the product already has pictures of. Those are not drawn again, and a
     new Style's back that is the same picture as one already there is not
     drawn either. Fronts are always drawn: each Style's variants show one. */
  existing = null,
  verify = process.env.ONBOARDING_MOCKUP_VERIFY !== "off",
  size = MOCKUP_SIZE
} = {}) {
  const log = (message) => {
    if (onLog) onLog(message);
  };
  const results = [];
  if (!product) return results;

  const plans = stylePlans(product);
  const hasDecoration = plans.some((plan) => plan.codes.length > 0);
  const classBShirt = isClassBShirt(product);
  /* The finish the renderer is asked for, per face: what that face's codes
     say (E## embroidered, F/B/RS/LS printed), "mixed" when one face carries
     both so the prompt says it per mark. A Class B shirt is embroidered
     throughout. Before this the product's one method covered every face, and
     a printed back on an embroidered item would have been drawn as thread. */
  const methodFor = (decorations) => {
    if (classBShirt) return "embroidery";
    const methods = [...new Set(decorations.map((d) => d.method).filter(Boolean))];
    if (methods.length === 1) return methods[0];
    if (methods.length > 1) return rules.DECORATION_MIXED;
    return product.decorationMethod === rules.DECORATION_EMBROIDERY ? "embroidery" : "print";
  };
  const productType = product.type || "garment";
  const styleNumber = product.styleNumber || "";
  // Front photo URL per colour, so the back lookup can find the same garment's
  // pair; the style description per colour, so a drawn blank is the right garment.
  const frontUrls = new Map();
  const specs = new Map();
  const lookup = supplierLookup === undefined ? defaultSupplierLookup(product, log, frontUrls, specs) : supplierLookup;
  const backLookup = supplierBackLookup === undefined ? (supplierLookup === undefined ? defaultSupplierBackLookup(product, log, frontUrls) : null) : supplierBackLookup;
  const generate = generateBlank === undefined ? defaultGenerateBlank(product, specs, log) : generateBlank;
  const derive = deriveBack === undefined ? defaultDeriveBack(product, log) : deriveBack;

  const has = typeof existing === "function" ? (colorName, styleName) => Boolean(existing(colorName, styleName)) : () => false;

  for (const color of colorEntries(product)) {
    // Nothing new in this colour: no blank is looked up or drawn for it.
    if (plans.every((plan) => has(color.name, plan.style))) continue;
    const colorCode = color.code || String(color.name).toUpperCase().replace(/[^A-Z0-9]+/g, "");
    const colorWarnings = [];
    if (!color.code) colorWarnings.push(`Color "${color.name}" has no approved color code; the file name uses "${colorCode}" until one is approved.`);
    const photos = photosFor(blankPhotos, color.name);
    // Backs the product already shows for this colour, by what is on them.
    const backKey = (plan) => plan.back.map((d) => d.code).join("/");
    const backsThere = new Set(plans.filter((plan) => has(color.name, plan.style)).map(backKey));
    // Every decorated product ships a back image (stock when nothing is on
    // the back), so a back base is needed whenever the product is decorated —
    // unless every back this run would draw is one the product already has.
    const backWanted = plans.some((plan) => !has(color.name, plan.style) && !backsThere.has(backKey(plan)));
    const bases = await resolveBases({
      product,
      color: color.name,
      photos,
      supplierLookup: lookup,
      supplierBackLookup: backLookup,
      generateBlank: generate,
      deriveBack: derive,
      needBack: hasDecoration && backWanted,
      log
    });
    colorWarnings.push(...bases.warnings);

    /* A face carrying the same codes in two Styles is the same picture: the
       other logo on the front leaves Style 2's back exactly Style 1's. It is
       rendered once — not paid for and verified again — and marked `sameAs`
       the first, so the build does not put it in the gallery twice. */
    const rendersByCodes = new Map();

    for (const plan of plans) {
      if (has(color.name, plan.style)) continue;
      const fileNameFor = (face) => rules.mockupFileName({ departmentCode, styleNumber, colorCode, style: plan.style, face });
      const tag = `${styleNumber} ${color.name}${plan.style ? ` ${plan.style}` : ""}`;

      for (const face of ["front", "back"]) {
        const decorations = plan[face];
        const faceBase = bases[face];
        if (face === "back" && backsThere.has(decorations.map((d) => d.code).join("/"))) {
          log(`${tag} back: the same picture is already on the product; not drawn again`);
          continue;
        }
        const entry = {
          color: color.name,
          colorCode: color.code,
          style: plan.style,
          face,
          buffer: null,
          fileName: fileNameFor(face),
          path: "stock",
          /* Why this face is not a render. warnings[] is a mixed bag — colour
             warnings, the Class B caveat, the AI-blank notice — so whichever
             happens to be first is not the explanation. */
          reason: "",
          base: bases[`${face}Source`],
          warnings: [...colorWarnings],
          verified: null
        };
        if (classBShirt) entry.warnings.push(CLASS_B_WARNING);

        if (!decorations.length) {
          // Nothing on this face: the blank itself is the image. A back face
          // with no base (undecorated item, no back photo) is simply absent.
          if (!faceBase) {
            if (face === "front") {
              entry.path = "render-failed";
              entry.reason = `No front blank for ${color.name}: upload a front photo of the blank.`;
              entry.warnings.push(entry.reason);
              results.push(entry);
            } else {
              log(`${tag}: no back photo supplied; back image skipped`);
            }
            continue;
          }
          entry.buffer = await stockImage(faceBase, size);
          results.push(entry);
          continue;
        }

        if (!faceBase) {
          entry.path = "render-failed";
          entry.reason = `No ${face} blank for ${color.name}: the ${face} decoration (${decorations.map((d) => d.code).join(", ")}) could not be rendered.`;
          entry.warnings.push(entry.reason);
          results.push(entry);
          continue;
        }

        const missing = decorations.filter((d) => !artworkFor(artwork, d.code)).map((d) => d.code);
        if (missing.length) {
          entry.path = "missing-artwork";
          entry.buffer = await stockImage(faceBase, size);
          entry.reason = `No artwork for ${missing.join(", ")}; the ${face} image is the blank. Upload the department's logo in the packet.`;
          entry.warnings.push(entry.reason);
          log(`${tag} ${face}: missing artwork for ${missing.join(", ")}`);
          results.push(entry);
          continue;
        }

        const sameKey = `${face}|${decorations.map((d) => d.code).join("/")}`;
        const earlier = rendersByCodes.get(sameKey);
        if (earlier) {
          entry.path = earlier.path;
          entry.buffer = earlier.buffer;
          entry.verified = earlier.verified;
          entry.warnings.push(...earlier.renderWarnings);
          entry.sameAs = earlier.fileName;
          log(`${tag} ${face}: same as ${earlier.fileName}; reused`);
          results.push(entry);
          continue;
        }

        const rendered = await renderFace({
          bases,
          face,
          decorations: decorations.map((d) => {
            const art = artworkFor(artwork, d.code);
            return {
              logo: { buffer: art.buffer, mimetype: art.mimetype || "image/png", originalName: art.name || `${rules.decorationFileStem(departmentCode, d.code)}.png` },
              label: d.label,
              tier: d.tier,
              method: d.method
            };
          }),
          method: methodFor(decorations),
          productType,
          size,
          log: (message) => log(`${tag} ${face}: ${message}`)
        });
        entry.path = rendered.path;
        const ownWarningsFrom = entry.warnings.length;
        entry.warnings.push(...rendered.warnings);
        entry.buffer = rendered.path === "render" ? await toSquare(rendered.buffer, size) : await stockImage(faceBase, size);

        if (verify && entry.path === "render") {
          entry.verified = await verifyMockup({
            buffer: entry.buffer,
            artwork: decorations.map((d) => {
              const art = artworkFor(artwork, d.code);
              return { buffer: art.buffer, name: art.name || d.code, mimetype: art.mimetype };
            }),
            expectation: { face, labels: decorations.map((d) => d.label), productType }
          });
          if (entry.verified.ok === false) entry.warnings.push(`Vision check flagged the ${face} image: ${entry.verified.notes}`);
        }
        // Only a picture that rendered is reused; a failed one gets its own try.
        if (plans.length > 1 && entry.path === "render") {
          rendersByCodes.set(sameKey, {
            fileName: entry.fileName,
            path: entry.path,
            buffer: entry.buffer,
            verified: entry.verified,
            renderWarnings: entry.warnings.slice(ownWarningsFrom)
          });
        }
        results.push(entry);
      }
    }
  }
  return results;
}

/*
 * One face through the renderer: first at the requested output size, then —
 * on ANY failure — once more at the model's default so a model that rejects
 * the custom size still produces a decorated image (upscaled afterwards).
 */
async function renderFace({ bases, face, decorations, method, productType, size, log }) {
  const warnings = [];
  const call = (withSize) =>
    getRenderers().renderFaceImage({
      baseBuffer: bases.front ? bases.front.model : bases.back.model,
      sourceFace: bases.front ? "front" : "back",
      face,
      decorations,
      method,
      productType,
      getBackBlank: async () => (bases.back ? bases.back.model : null),
      onLog: log,
      ...(withSize ? { size: `${size}x${size}` } : {}),
      quality: "high",
      throwOnFailure: true
    });
  try {
    const first = await call(true);
    return { buffer: first.buffer, path: "render", warnings };
  } catch (error) {
    log(`render at ${size}x${size} failed (${error.message}); retrying at the model default`);
  }
  try {
    const second = await call(false);
    warnings.push(UPSCALED_WARNING);
    return { buffer: second.buffer, path: "render", warnings };
  } catch (error) {
    warnings.push(`Render failed twice (${error.message}); the ${face} image is the blank.`);
    log(`render failed again (${error.message}); shipping the blank`);
    return { buffer: null, path: "render-failed", warnings };
  }
}

/* ---------------------------------------------------------------------------
   Vision check
   ------------------------------------------------------------------------- */

function dataUrl(buffer, mimetype = "image/png") {
  return `data:${mimetype};base64,${buffer.toString("base64")}`;
}

/**
 * Read the render back: is the artwork there, where it was asked for, and
 * did the model invent any text? Never throws — an unavailable model is
 * { ok: null } so the build carries on and the report says it was not checked.
 */
async function verifyMockup({ buffer, artwork = [], expectation = {} } = {}) {
  try {
    if (!Buffer.isBuffer(buffer)) throw new Error("no image to check");
    // The check does not need 2000 px; a smaller copy keeps the call cheap.
    const preview = await sharp(buffer).resize({ width: 1024, height: 1024, fit: "inside" }).png().toBuffer();
    const content = [
      {
        type: "text",
        text:
          `Image 1 is a product mockup of a ${expectation.productType || "garment"} shown from the ${expectation.face || "front"}. ` +
          `The remaining ${artwork.length} image(s) are the artwork files that should appear on it, placed at: ${(expectation.labels || []).join(", ") || "as decorated"}. ` +
          "Check the mockup against the artwork and answer with a JSON object only: " +
          '{"artworkVisible": true|false, "placementMatches": true|false, "inventedText": true|false, "notes": "one or two short sentences"}. ' +
          "artworkVisible is true when the artwork is reproduced with the same text, colours and shapes as its file. " +
          "placementMatches is true when each mark sits on the named location. " +
          "inventedText is true when the garment carries any lettering, logo or graphic that is not in the artwork files. " +
          /* The blank itself carries the maker's mark — Carhartt's pocket label,
             a Richardson side tab — and the check flagged it as invented on
             every Carhartt render, a warning Dan cannot act on. */
          "The manufacturer's own sewn label, woven tab or small brand patch that the blank garment ships with (such as a Carhartt pocket label) is part of the garment, not invented text, and does not count."
      },
      { type: "image_url", image_url: { url: dataUrl(preview) } }
    ];
    for (const art of artwork) {
      if (Buffer.isBuffer(art && art.buffer)) content.push({ type: "image_url", image_url: { url: dataUrl(art.buffer, art.mimetype || "image/png") } });
    }
    const answer = await getRenderers().reason({ messages: [{ role: "user", content }], jsonObject: true, maxTokens: 300, temperature: 0 });
    const parsed = parseJsonObject(answer);
    const ok = parsed.artworkVisible === true && parsed.placementMatches === true && parsed.inventedText !== true;
    const notes = String(parsed.notes || "").trim() || (ok ? "artwork visible in the expected place" : "the check did not confirm the artwork");
    return { ok, notes, artworkVisible: parsed.artworkVisible === true, placementMatches: parsed.placementMatches === true, inventedText: parsed.inventedText === true };
  } catch (error) {
    return { ok: null, notes: `verification unavailable: ${error.message}` };
  }
}

function parseJsonObject(text) {
  const raw = String(text || "").trim();
  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("the model did not answer with JSON");
    return JSON.parse(match[0]);
  }
}

/* ---------------------------------------------------------------------------
   Banner (§6.3)
   ------------------------------------------------------------------------- */

/*
 * Which ground the logo goes on. A logo delivered as a JPEG on white has an
 * opaque white margin baked in, so only a white banner hides it; anything
 * with transparency (or a non-white margin) goes on black, which is how Dan's
 * live banners look.
 */
async function pickBannerBackground(rasterPng) {
  const { data, info } = await sharp(rasterPng)
    .resize({ width: 64, height: 64, fit: "fill", kernel: "nearest" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const px = (x, y) => {
    const i = (y * info.width + x) * info.channels;
    return { r: data[i], g: data[i + 1], b: data[i + 2], a: data[i + 3] };
  };
  const corners = [px(0, 0), px(info.width - 1, 0), px(0, info.height - 1), px(info.width - 1, info.height - 1)];
  const opaqueWhite = corners.every((c) => c.a >= 250 && c.r >= 235 && c.g >= 235 && c.b >= 235);
  return opaqueWhite ? "#ffffff" : "#000000";
}

/**
 * The collection banner: the logo centred on a plain ground at 3584 × 2048.
 * Deterministic — no model call — so every re-run yields the same banner.
 */
async function renderBanner({ logoBuffer, logoMimetype = "" } = {}) {
  const { kind, pipeline } = openImage(logoBuffer, { mimetype: logoMimetype });
  let raster;
  try {
    raster = await pipeline.rotate().ensureAlpha().png().toBuffer();
  } catch (error) {
    rethrowUnreadable(error, kind);
  }
  const background = await pickBannerBackground(raster);

  // Trim the margin (transparent, or the uniform colour at the top-left) so
  // the logo, not its file's padding, is what gets centred. A logo that is
  // one flat colour trims to nothing; it is used as-is.
  let trimmed = raster;
  try {
    const result = await sharp(raster).trim({ threshold: 12 }).png().toBuffer({ resolveWithObject: true });
    if (result.info.width > 0 && result.info.height > 0) trimmed = result.data;
  } catch {
    trimmed = raster;
  }

  const maxWidth = Math.round(BANNER.width * BANNER_LOGO_MAX_WIDTH);
  const maxHeight = Math.round(BANNER.height * BANNER_LOGO_MAX_HEIGHT);
  const logo = await sharp(trimmed)
    .resize({ width: maxWidth, height: maxHeight, fit: "inside", withoutEnlargement: false, kernel: "lanczos3" })
    .png()
    .toBuffer({ resolveWithObject: true });

  const buffer = await sharp({
    create: { width: BANNER.width, height: BANNER.height, channels: 3, background }
  })
    .composite([
      {
        input: logo.data,
        left: Math.round((BANNER.width - logo.info.width) / 2),
        top: Math.round((BANNER.height - logo.info.height) / 2)
      }
    ])
    .png()
    .toBuffer();

  return { buffer, background, logo: { width: logo.info.width, height: logo.info.height } };
}

/**
 * Which packet file becomes the banner logo (§6.3 order: the department's
 * pick → scramble → chest → back). Files carry { assetId|id, name, kind,
 * role }; returns { id, assetId, name, role, reason } or null when no artwork
 * file has one of those roles.
 */
async function bannerLogoChoice(packetFiles = []) {
  const candidates = (packetFiles || [])
    .filter((f) => f && (f.kind === "artwork" || f.role))
    .map((f) => ({ id: f.assetId || f.id || "", assetId: f.assetId || f.id || "", name: f.name || "", role: f.role || "", kind: f.kind || "" }));
  const chosen = rules.chooseBannerLogo(candidates);
  if (!chosen) return null;
  return { id: chosen.id, assetId: chosen.assetId, name: chosen.name, role: chosen.role, reason: chosen.reason };
}

module.exports = {
  MOCKUP_SIZE,
  BANNER,
  MODEL_INPUT_SIZE,
  CLASS_B_WARNING,
  UPSCALED_WARNING,
  setRenderers,
  normalizeBlank,
  toSquare,
  decorationPlan,
  stylePlans,
  isClassBShirt,
  renderProductMockups,
  supplierQuery,
  verifyMockup,
  renderBanner,
  bannerLogoChoice
};
