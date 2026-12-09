/*
 * Updating a product that is already in Shopify — the pure part.
 *
 * Dan, 2026-11-20: Noroton Heights sent two more logos after its store was
 * built, and the only ways to offer them were to delete every product and
 * build again, or to add the variants by hand in Shopify. A built product's
 * row can now gain colours, sizes and logos (Styles), and "Update product"
 * adds what Shopify does not have yet.
 *
 * The rule the whole feature rests on: AN UPDATE ONLY ADDS. The variants,
 * prices, SKUs and pictures already on the product are never rewritten or
 * removed, so a product Dan has priced and made Active is safe to update.
 * What is missing is worked out from the live product every time, which
 * makes a re-run (or a run resumed after a restart) add only what is still
 * missing.
 *
 *   planProductUpdate(expanded, snapshot)  what an update would add
 *   rowFromLiveProduct(snapshot)           the row of a product the agent
 *                                          has no row for, read off its SKUs
 *   additiveChange(before, after)          whether a saved row only GAINED
 *                                          colours, sizes or Styles
 *
 * No I/O here: `expanded` is rules.expandProduct's result and `snapshot` is
 * shopifyOnboarding.productSnapshot's.
 */

const rules = require("./onboardingRules");

const { OPTION_COLOR, OPTION_SIZE, OPTION_STYLE } = rules;
const KNOWN_OPTIONS = [OPTION_COLOR, OPTION_SIZE, OPTION_STYLE];
const FIRST_STYLE = rules.styleName(1);

function clean(value) {
  return String(value == null ? "" : value).trim();
}

function sizeKey(value) {
  const n = rules.normalizeSize(value);
  return n.error ? clean(value).toUpperCase() : n.size;
}

function colorKey(value) {
  return rules.normalizeColorName(value);
}

function pairKey(color, style) {
  return `${colorKey(color)}|${clean(style)}`;
}

function variantKey(color, size, style) {
  return `${colorKey(color)}|${sizeKey(size)}|${clean(style)}`;
}

function optionMap(variant) {
  return new Map((variant?.selectedOptions || []).map((o) => [o.name, o.value]));
}

function mostCommon(values) {
  const counts = new Map();
  for (const value of values) if (value) counts.set(value, (counts.get(value) || 0) + 1);
  let best = "";
  let n = 0;
  for (const [value, count] of counts) if (count > n) [best, n] = [value, count];
  return best;
}

/* Products made by hand before the agent do not all name their options
   Color, Size and Style, and many leave one out: a single-colour tee has
   only Size, a hat sold in two logos only Style, a one-of-a-kind item none
   at all — the colour and size are in its SKUs (STYLE-SIZE-COLOUR-CODE-…)
   all the same. A survey of the store on 2026-12-02 found 1,382 of 3,533
   products the agent refused for that alone. So an option is known by the
   names the store uses for it, and one that is missing is read off the
   SKUs. */
const ROLE_NAMES = {
  color: /^(shirt |garment |hat )?colou?rs?$/i,
  size: /^(sizes?|s|accessory size|shirt size|hat size)$/i,
  style: /^(style|front logo|logo)( \(choose one\))?:?$/i
};

// Shopify's placeholder on a product with one variant and no options.
function isDefaultTitle(snapshot) {
  const options = snapshot?.options || [];
  if (options.length !== 1 || clean(options[0].name) !== "Title") return false;
  const values = options[0].values || [];
  return values.length <= 1 && (!values.length || clean(values[0]) === "Default Title");
}

/* Which of the product's options is its colour, its size and its Style, by
   the name Shopify has for each (null when the product has none), and the
   options that are none of the three. */
function optionRoles(snapshot) {
  const roles = { color: null, size: null, style: null, foreign: [] };
  if (isDefaultTitle(snapshot)) return roles;
  for (const option of snapshot?.options || []) {
    const name = clean(option.name);
    const role = ["color", "size", "style"].find((r) => !roles[r] && ROLE_NAMES[r].test(name));
    if (role) roles[role] = name;
    else roles.foreign.push(name);
  }
  // "Variant" is what a lone option is often left as; here it holds sizes.
  if (!roles.size) {
    const at = roles.foreign.findIndex((name) => /^variants?$/i.test(name));
    const values = at >= 0 ? (snapshot.options.find((o) => clean(o.name) === roles.foreign[at])?.values || []) : [];
    if (values.length && values.every((value) => !rules.normalizeSize(value).error)) {
      roles.size = roles.foreign[at];
      roles.foreign.splice(at, 1);
    }
  }
  return roles;
}

/* The colour code and the size of a product that has no option for them,
   read off its SKUs: every SKU must name the same one. */
function impliedValues(snapshot, roles, departmentCode) {
  const out = { colorCode: "", size: "", problems: [] };
  if (roles.color && roles.size) return out;
  const parsed = (snapshot?.variants || [])
    .map((variant) => rules.parseSku(variant.sku, { departmentCode }))
    .filter((sku) => sku && sku.shape === "style-size-color-code");
  if (!parsed.length) return out;
  if (!roles.color) {
    const codes = [...new Set(parsed.map((sku) => clean(sku.colorCode).toUpperCase()))];
    if (codes.length === 1) out.colorCode = codes[0];
    else out.problems.push(`In Shopify this product has no ${OPTION_COLOR} option, and its SKUs carry ${codes.length} colour codes (${codes.slice(0, 4).join(", ")}), so the agent cannot tell which variant is which colour. Add to it in Shopify.`);
  }
  if (!roles.size) {
    const sizes = [...new Set(parsed.map((sku) => clean(sku.size)))];
    if (sizes.length === 1) out.size = sizes[0];
    else out.problems.push(`In Shopify this product has no ${OPTION_SIZE} option, and its SKUs carry ${sizes.length} sizes (${sizes.slice(0, 4).join(", ")}), so the agent cannot tell which variant is which size. Add to it in Shopify.`);
  }
  return out;
}

/* Why the agent cannot add to this product, or "" when it can: an option that
   is not its colour, size or Style (a "Back Print" or "Sleeve Length"
   choice) is something the row cannot describe. */
function optionsProblem(snapshot) {
  const roles = optionRoles(snapshot);
  if (!roles.foreign.length) return "";
  const have = (snapshot?.options || []).map((o) => clean(o.name)).join(", ");
  return `In Shopify this product's options are ${have}. The agent can add variants only to a product whose options are ${OPTION_COLOR}, ${OPTION_SIZE} and ${OPTION_STYLE}; add to this one in Shopify.`;
}

/* A variant as the rest of the agent reads one: its colour, size and Style
   under the agent's own option names, whatever Shopify calls them, with the
   colour or size the product has no option for filled in. `read` is
   plan.read. */
function canonicalVariant(variant, read) {
  const options = optionMap(variant);
  const pick = (role, own) => {
    const name = read?.names?.[role];
    if (name && options.has(name)) return options.get(name);
    if (options.has(own)) return options.get(own);
    return read?.implied?.[role] || "";
  };
  const selectedOptions = [
    { name: OPTION_COLOR, value: pick("color", OPTION_COLOR) },
    { name: OPTION_SIZE, value: pick("size", OPTION_SIZE) }
  ];
  const style = pick("style", OPTION_STYLE);
  if (style) selectedOptions.push({ name: OPTION_STYLE, value: style });
  return { ...variant, selectedOptions };
}

/**
 * What "Update product" would add to the live product.
 *
 * Returns {
 *   ok, problems[], warnings[],
 *   addStyleOption   the product has no Style option yet and the row now has
 *                    Styles: the option is added and every variant already
 *                    there becomes Style 1
 *   variants[]       the variants to create: { color, size, style, sku,
 *                    optionValues }
 *   newPairs[]       { color, style } pairs no live variant has — the ones
 *                    that need mockups
 *   livePairs[]      "color|style" keys already on the product
 *   newColors[], newSizes[], newStyles[]   for saying what will happen
 *   liveCount, extraLive   variants in Shopify; those the row does not list
 * }
 */
// The name of the row's first Style: what a product with no Style option yet
// is sold as, and whose picture a mockup made before the row had Styles is.
function firstStyleOf(expanded) {
  return clean(expanded?.product?.styles?.[0]?.name) || FIRST_STYLE;
}

function planProductUpdate(expanded, snapshot, { departmentCode = "" } = {}) {
  const problems = [];
  const warnings = [];
  const out = {
    ok: false,
    problems,
    warnings,
    addStyleOption: false,
    firstStyle: FIRST_STYLE,
    // { name, value }: an option the product lacks and a new variant needs;
    // every variant already there takes `value`.
    addColorOption: null,
    addSizeOption: null,
    // How to read a variant of this product (canonicalVariant).
    read: { names: { color: null, size: null, style: null }, implied: { color: "", size: "" } },
    variants: [],
    newPairs: [],
    livePairs: [],
    newColors: [],
    newSizes: [],
    newStyles: [],
    liveCount: (snapshot?.variants || []).length,
    extraLive: 0,
    // An ending every live SKU carries beyond the row's own ("/E00").
    skuEnding: ""
  };
  if (!snapshot) {
    problems.push("This product is no longer in Shopify.");
    return out;
  }
  const optionTrouble = optionsProblem(snapshot);
  if (optionTrouble) {
    problems.push(optionTrouble);
    return out;
  }
  if (!expanded?.ok) {
    problems.push(...(expanded?.errors || ["The row has not passed validation."]));
    return out;
  }

  const roles = optionRoles(snapshot);
  const implied = impliedValues(snapshot, roles, departmentCode);
  if (implied.problems.length) {
    problems.push(...implied.problems);
    return out;
  }
  // The colour the row gives the code every SKU carries; the code itself otherwise.
  const impliedColor = roles.color
    ? ""
    : expanded.variants.find((variant) => clean(variant.colorCode).toUpperCase() === implied.colorCode)?.color || implied.colorCode;
  out.read = { names: { color: roles.color, size: roles.size, style: roles.style }, implied: { color: impliedColor, size: implied.size } };
  const colorOf = (options) => (roles.color ? options.get(roles.color) : impliedColor);
  const sizeOf = (options) => (roles.size ? options.get(roles.size) : implied.size);

  const liveHasStyle = Boolean(roles.style);
  const wantStyles = expanded.product.styles.some((s) => s.name);
  if (liveHasStyle && !wantStyles) {
    problems.push(`In Shopify this product is sold in Styles, and the row has none. Add the Styles to the row as they are in Shopify before adding to it.`);
    return out;
  }
  out.addStyleOption = wantStyles && !liveHasStyle;
  // A product gaining its Style option: what is there becomes the row's
  // first Style, "Style 1" or the name typed for it.
  out.firstStyle = firstStyleOf(expanded);
  const liveStyleOf = (options) => (liveHasStyle ? clean(options.get(roles.style)) : wantStyles ? out.firstStyle : "");

  const liveKeys = new Map();
  const livePairs = new Set();
  const liveColors = new Set();
  const liveSizes = new Set();
  const liveStyles = new Set();
  const liveColorCodes = new Map();
  const liveSkus = new Set();
  // A value Shopify already has is named exactly as Shopify spells it, or a
  // new variant in "navy" would open a second colour beside "Navy".
  const liveColorNames = new Map();
  const liveSizeNames = new Map();
  for (const variant of snapshot.variants || []) {
    const options = optionMap(variant);
    const color = colorOf(options);
    const size = sizeOf(options);
    const style = liveStyleOf(options);
    if (!liveColorNames.has(colorKey(color))) liveColorNames.set(colorKey(color), color);
    if (!liveSizeNames.has(sizeKey(size))) liveSizeNames.set(sizeKey(size), size);
    liveKeys.set(variantKey(color, size, style), variant);
    livePairs.add(pairKey(color, style));
    liveColors.add(colorKey(color));
    liveSizes.add(sizeKey(size));
    liveStyles.add(style);
    if (clean(variant.sku)) liveSkus.add(clean(variant.sku).toUpperCase());
    /* The colour code the product already uses for this colour. A new Style
       of a colour that is there keeps that code, whatever the Color Code List
       says today, so one colour never carries two codes on one product. */
    const parsed = rules.parseSku(variant.sku, { departmentCode });
    if (parsed?.colorCode && parsed.shape === "style-size-color-code" && !liveColorCodes.has(colorKey(color))) {
      liveColorCodes.set(colorKey(color), parsed.colorCode.toUpperCase());
    }
  }
  out.livePairs = [...livePairs];
  /* A product with no Color (or Size) option gains it only when a new variant
     needs it — a new colour beside the one it has always been sold in. */
  if (!roles.color && expanded.variants.some((variant) => !liveColors.has(colorKey(variant.color)))) {
    out.addColorOption = { name: OPTION_COLOR, value: impliedColor };
  }
  if (!roles.size && expanded.variants.some((variant) => !liveSizes.has(sizeKey(variant.size)))) {
    out.addSizeOption = { name: OPTION_SIZE, value: implied.size };
  }

  const wantedKeys = new Set();
  const newPairs = new Map();
  const skuFor = (variant) => {
    const liveCode = liveColorCodes.get(colorKey(variant.color));
    return liveCode && liveCode !== clean(variant.colorCode).toUpperCase()
      ? rules.buildSku({ styleNumber: expanded.product.styleNumber, size: variant.size, colorCode: liveCode, departmentCode, decorationCodes: variant.decorationCodes })
      : variant.sku;
  };
  /* An ending Dan gave every SKU of the product by hand after it was built
     (Noroton Heights' tees all end "/E00") belongs on the new ones too: when
     each variant already there is the row's SKU plus the SAME extra ending,
     the new variants take that ending. One variant without it, or two
     different endings, and nothing is assumed. */
  const endings = new Set();
  let skuDiffers = 0;
  for (const variant of expanded.variants) {
    const live = liveKeys.get(variantKey(variant.color, variant.size, clean(variant.style)));
    const mine = clean(skuFor(variant)).toUpperCase();
    const theirs = clean(live?.sku).toUpperCase();
    if (!live || !mine || !theirs) continue;
    if (theirs !== mine) skuDiffers += 1;
    endings.add(theirs.startsWith(mine) ? theirs.slice(mine.length) : null);
  }
  const ending = endings.size === 1 ? [...endings][0] : null;
  out.skuEnding = ending && /^[\/-][A-Z0-9\/-]+$/.test(ending) ? ending : "";
  if (out.skuEnding) skuDiffers = 0;

  for (const variant of expanded.variants) {
    const style = clean(variant.style);
    const key = variantKey(variant.color, variant.size, style);
    wantedKeys.add(key);
    if (liveKeys.get(key)) continue;
    const base = skuFor(variant);
    const sku = base ? `${base}${out.skuEnding}` : base;
    if (sku && liveSkus.has(clean(sku).toUpperCase())) {
      problems.push(`${variant.color} / ${variant.size}${style ? ` / ${style}` : ""} would get the SKU ${sku}, which another variant of this product already has. The row's logos do not match how the product was built; check its decoration codes.`);
      continue;
    }
    // Under the names Shopify has for them, and only the options the product has.
    const optionValues = [];
    if (roles.color || out.addColorOption) optionValues.push({ optionName: roles.color || OPTION_COLOR, name: liveColorNames.get(colorKey(variant.color)) || variant.color });
    if (roles.size || out.addSizeOption) optionValues.push({ optionName: roles.size || OPTION_SIZE, name: liveSizeNames.get(sizeKey(variant.size)) || variant.size });
    if (style) optionValues.push({ optionName: roles.style || OPTION_STYLE, name: style });
    out.variants.push({ color: variant.color, size: variant.size, style: style || null, sku, decorationCodes: variant.decorationCodes, optionValues });
    if (!livePairs.has(pairKey(variant.color, style))) newPairs.set(pairKey(variant.color, style), { color: variant.color, style: style || null });
    if (!liveColors.has(colorKey(variant.color)) && !out.newColors.includes(variant.color)) out.newColors.push(variant.color);
    if (!liveSizes.has(sizeKey(variant.size)) && !out.newSizes.includes(variant.size)) out.newSizes.push(variant.size);
    if (style && !liveStyles.has(style) && !out.newStyles.includes(style)) out.newStyles.push(style);
  }
  out.newPairs = [...newPairs.values()];
  out.extraLive = [...liveKeys.keys()].filter((key) => !wantedKeys.has(key)).length;

  if (out.skuEnding && out.variants.length) {
    warnings.push(`Every SKU on this product ends in "${out.skuEnding}" (added in Shopify after it was built), so the new SKUs end in it too.`);
  }
  if (skuDiffers) {
    warnings.push(`${skuDiffers} variant${skuDiffers === 1 ? "" : "s"} already in Shopify carr${skuDiffers === 1 ? "ies a SKU" : "y SKUs"} the row would write differently. They are left exactly as they are.`);
  }
  if (out.extraLive) {
    warnings.push(`${out.extraLive} variant${out.extraLive === 1 ? "" : "s"} in Shopify ${out.extraLive === 1 ? "is" : "are"} not on this row (a colour, size or Style removed here). An update never removes a variant; delete ${out.extraLive === 1 ? "it" : "them"} in Shopify if ${out.extraLive === 1 ? "it is" : "they are"} not wanted.`);
  }
  const total = out.liveCount + out.variants.length;
  if (total > rules.SHOPIFY_MAX_VARIANTS) {
    problems.push(`The product would have ${total} variants, more than the ${rules.SHOPIFY_MAX_VARIANTS} Shopify allows on one product. Add fewer colours, sizes or logos.`);
  }
  out.ok = problems.length === 0;
  return out;
}

/**
 * The row of a product that is in the store but not on the agent's record —
 * one built by hand, or in a store that predates the agent. Everything the
 * row needs is on the product: Color, Size and Style are its options, and
 * each SKU spells STYLE-SIZE-COLOR-CODE-DECORATIONS.
 *
 * Returns { row, problems[] }; `row` is null when the product cannot be read
 * that way, and `problems` says why in words Dan can act on.
 */
function rowFromLiveProduct(snapshot, { departmentCode = "", colorTable = rules.COLOR_CODES_SEED } = {}) {
  const problems = [];
  if (!snapshot) return { row: null, problems: ["This product is no longer in Shopify."] };
  const optionTrouble = optionsProblem(snapshot);
  if (optionTrouble) return { row: null, problems: [optionTrouble] };

  const code = clean(departmentCode).toUpperCase();
  const variants = snapshot.variants || [];
  /* A code numbered 00 ("…-F01/B01/E00") is not a logo: it is added to a
     product's SKUs by hand in Shopify. It is left out of the row's codes,
     and the new SKUs take it as the ending every SKU of the product shares. */
  const parsed = variants.map((variant) => {
    const sku = rules.parseSku(variant.sku, { departmentCode: code });
    return { variant, sku: sku ? { ...sku, decorations: (sku.decorations || []).filter((c) => !/^[A-Z]+00$/.test(c)) } : sku };
  });
  const readable = parsed.filter((p) => p.sku && p.sku.shape === "style-size-color-code");
  if (!readable.length) {
    const sample = clean(variants[0]?.sku);
    problems.push(
      sample
        ? `This product's SKUs (e.g. ${sample}) are not STYLE-SIZE-COLOUR-${code || "CODE"}-DECORATIONS, so the agent cannot tell how it was built. Add to it in Shopify.`
        : "This product's variants have no SKUs, so the agent cannot tell how it was built. Add to it in Shopify."
    );
    return { row: null, problems };
  }

  const roles = optionRoles(snapshot);
  const implied = impliedValues(snapshot, roles, code);
  if (implied.problems.length) return { row: null, problems: implied.problems };
  const option = (name) => (name ? (snapshot.options || []).find((o) => clean(o.name) === name)?.values || [] : []);
  const styleValues = option(roles.style);
  // The colour a code stands for on the Color Code List; the code when it is not there.
  const listed = (colorCode) => {
    const rows = (colorTable || []).filter((row) => clean(row?.code).toUpperCase() === colorCode && row.status !== "retired");
    return clean((rows.find((row) => row.preferred) || rows[0])?.color) || colorCode;
  };
  const colorNames = roles.color ? option(roles.color).map(clean).filter(Boolean) : [listed(implied.colorCode)];
  const sizeNames = roles.size ? option(roles.size).map(clean).filter(Boolean) : [implied.size];
  /* The code each colour carries in the product's own SKUs. The row keeps
     it, so a colour the Color Code List does not have ("Sport Grey" as SG)
     is not a reason to refuse a product that has sold under it for years. */
  const colorCodes = {};
  for (const p of readable) {
    const name = roles.color ? optionMap(p.variant).get(roles.color) : colorNames[0];
    const key = colorKey(name);
    if (key && p.sku.colorCode && !colorCodes[key]) colorCodes[key] = clean(p.sku.colorCode).toUpperCase();
  }
  const codesOf = (list) => mostCommon(list.map((p) => p.sku.decorations.join("/")));
  let styles = [];
  let decorationCodes = codesOf(readable);
  if (styleValues.length > 1 || (styleValues.length === 1 && styleValues[0] !== FIRST_STYLE)) {
    /* A product made before the agent names its Styles after the logos
       ("SAC Fire (Embroidery)", "Station 6 (Embroidery)"). Those names are
       kept on the row exactly as Shopify spells them, so what is added sits
       beside them (Dan, Sacramento, 2026-12-01). Styles the agent numbered
       itself need no name on the row. */
    const numbered = styleValues.every((value, i) => value === rules.styleName(i + 1));
    styles = styleValues.map((value) => ({
      ...(numbered ? {} : { name: value }),
      decorationCodes: codesOf(readable.filter((p) => optionMap(p.variant).get(roles.style) === value))
    }));
    if (styles.some((s) => !s.decorationCodes)) {
      problems.push("A Style on this product has no decoration codes in its SKUs, so the agent cannot tell its logos apart. Add to it in Shopify.");
      return { row: null, problems };
    }
    const codeSets = styles.map((s) => s.decorationCodes);
    if (new Set(codeSets).size !== codeSets.length) {
      problems.push("Two Styles on this product carry the same decoration codes in their SKUs, so the agent cannot tell their logos apart. Add to it in Shopify.");
      return { row: null, problems };
    }
    decorationCodes = styles[0].decorationCodes;
  }

  const allCodes = [...new Set([decorationCodes, ...styles.map((s) => s.decorationCodes)].flatMap((value) => value.split("/").filter(Boolean)))];
  const methods = new Set(allCodes.map((c) => rules.parseDecorationCode(c).method).filter(Boolean));
  const applied = allCodes.filter((c) => /^[EP]\d{2}$/.test(c));
  const tags = (snapshot.tags || []).map((t) => clean(t));
  const row = {
    brand: "",
    styleNumber: mostCommon(readable.map((p) => clean(p.sku.style).toUpperCase())),
    type: clean(snapshot.productType),
    title: clean(snapshot.title),
    colors: colorNames,
    colorCodes,
    sizes: sizeNames,
    decorationMethod: methods.size === 1 ? [...methods][0] : "",
    decorationCodes,
    styles,
    otherLogos: [],
    fulfillment: rules.VENDORS.includes(clean(snapshot.vendor)) ? clean(snapshot.vendor) : "",
    classB: tags.includes(rules.TAG_UNIFORM),
    /* One embroidered logo and nothing else says where it is: the front. So
       does each Style that is one embroidered logo and nothing else. */
    placements: !styles.length
      ? applied.length === 1 ? { [applied[0]]: "F" } : {}
      : styles.every((s) => /^[EP]\d{2}$/.test(s.decorationCodes)) ? Object.fromEntries(styles.map((s) => [s.decorationCodes, "F"])) : {},
    logoMap: {}
  };
  return { row, problems };
}

/* The spec of a row as far as an update cares: what each Style is, and the
   colours and sizes it comes in. */
function specOf(product) {
  const p = product || {};
  const styles = Array.isArray(p.styles) && p.styles.length ? p.styles : [{ decorationCodes: p.decorationCodes }];
  const sizes = rules.expandSizeList(Array.isArray(p.sizes) ? p.sizes : [], { hat: rules.isHeadwearText(`${p.type || ""} ${p.title || ""}`) });
  const entries = (obj) => Object.entries(obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {}).filter(([, v]) => v);
  return {
    method: clean(p.decorationMethod).toLowerCase(),
    styles: styles.map((s) => rules.normalizeDecorations(s?.decorationCodes).codes.join("/")),
    names: styles.map((s) => clean(s?.name)),
    colors: (Array.isArray(p.colors) ? p.colors : []).map((c) => colorKey(typeof c === "string" ? c : c?.name)).filter(Boolean),
    sizes: [...new Set(sizes.map(sizeKey))],
    placements: new Map(entries(p.placements)),
    logoMap: new Map(entries(p.logoMap))
  };
}

/**
 * True when `after` is `before` with colours, sizes or Styles ADDED and
 * nothing that was there changed: the same Styles in the same order first,
 * the same logo and spot for every code the row already had. Then the
 * mockups already made are still right, and an update can add the rest.
 */
function additiveChange(before, after) {
  const a = specOf(before);
  const b = specOf(after);
  const within = (small, big) => small.every((value) => big.includes(value));
  if (!within(a.colors, b.colors) || !within(a.sizes, b.sizes)) return false;
  if (a.styles.length > b.styles.length) return false;
  if (!a.styles.every((codes, i) => codes === b.styles[i])) return false;
  /* A Style renamed on the row is no longer the Style Shopify has. A row
     that had no Styles is not selling one yet: its logos may take a name as
     they become the first Style. */
  const hadStyles = Array.isArray(before?.styles) && before.styles.length > 0;
  if (hadStyles && !a.names.every((name, i) => name === b.names[i])) return false;
  // The method may be filled in ("" → what the codes say), never switched.
  if (a.method && b.method && a.method !== b.method) return false;
  for (const [code, value] of a.placements) if (b.placements.get(code) !== value) return false;
  for (const [code, value] of a.logoMap) if (b.logoMap.get(code) !== value) return false;
  /* A code the row already had gaining a logo or a spot changes its picture
     too ("Default" → a picked file). Codes new to the row may bring theirs. */
  const oldCodes = new Set(a.styles.flatMap((codes) => codes.split("/").filter(Boolean)));
  for (const code of b.logoMap.keys()) if (oldCodes.has(code) && !a.logoMap.has(code)) return false;
  for (const code of b.placements.keys()) if (oldCodes.has(code) && !a.placements.has(code)) return false;
  return true;
}

module.exports = {
  FIRST_STYLE,
  firstStyleOf,
  pairKey,
  variantKey,
  colorKey,
  sizeKey,
  optionsProblem,
  optionRoles,
  canonicalVariant,
  planProductUpdate,
  rowFromLiveProduct,
  additiveChange
};
