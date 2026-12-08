const OpenAI = require("openai");
const fetch = require("node-fetch");
const sharp = require("sharp");
const { frameGarment } = require("./garmentFrame");
const { extractSupplierFacts } = require("./ai");
const { lookupSupplierLink, saveSupplierLink, readSupplierPhoto, cachedSupplierLinks } = require("./linkBook");

/*
 * Source the BLANK garment photo from the supplier instead of generating it.
 *
 * An image model does not know what "NL3600" looks like — it draws a plausible
 * t-shirt, which is why generated bases did not match the style numbers the
 * department ordered. Manufacturers and authorised distributors publish flat,
 * front-facing, undecorated photos of every style; that photo IS the correct
 * garment, so the department's logo lands on the real thing.
 *
 * Order of preference:
 *   1. the supplier's own flat-front product photo (exact garment), else
 *   2. generation guided by the specs fetched here (close, not exact), else
 *   3. generation from the policy wording alone (the original behaviour).
 *
 * Nothing here is trusted on faith. A search result is a claim about a URL, not
 * evidence: every candidate is downloaded and then checked by vision for the
 * right garment, the right colour, no decoration, and a flat front view. A
 * model shot is rejected outright — placement maths assumes a flat lay, so a
 * photo of a person would put the logo on a face.
 */

const SEARCH_MODEL = process.env.OPENAI_SEARCH_MODEL || "gpt-4o";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const PAGE_TIMEOUT_MS = 20000;
// Distributor product pages (jiffy, joesusa) routinely exceed 3MB of HTML;
// 6MB keeps them readable without letting a runaway page eat the process.
const MAX_HTML_BYTES = 6_000_000;
const MAX_IMAGE_BYTES = 12_000_000;
const MIN_IMAGE_EDGE = 500;
/* A blank photo an operator uploads is judged by a looser bar than a web
   thumbnail: the row it was uploaded on renders it whatever its size, so a
   photo good enough for that row is good enough to keep for the next
   department. Cochiti's PC61 photo (483x724) was refused at 500 and Truckee
   Meadows was drawn an invented tee the next day. Only a thumbnail that could
   never pass as a product image is refused. */
const MIN_UPLOAD_EDGE = 300;
const CANVAS = 1024;

// Repeated onboarding runs and multi-colour departments hit the same styles, so
// keep results for the life of the process. Cheap, and it keeps a re-run after
// a review-gate rejection from paying for the same searches twice.
const cache = new Map();

function client() {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is missing. Add a fresh key to .env before running onboarding.");
  }
  return new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
}

function supplierBlanksEnabled() {
  return String(process.env.SUPPLIER_BLANKS || "on").toLowerCase() !== "off";
}

function parseJsonLoose(text) {
  const cleaned = String(text || "")
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "");
  try {
    return JSON.parse(cleaned);
  } catch (error) {
    // Web-search answers often wrap JSON in prose; take the outermost object.
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch (inner) {
        return null;
      }
    }
    return null;
  }
}

function absoluteUrl(raw, pageUrl) {
  try {
    const url = new URL(String(raw).replace(/&amp;/g, "&"), pageUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch (error) {
    return null;
  }
}

/*
 * A spec sheet, size chart or technical drawing is not a photo of the garment,
 * whatever page it sits on. Next Level's own product page carries
 * "3600-WEBSITE-SPEC.jpg" — an outline tee and a measurement table — and it
 * was booked as the Midnight Navy blank: Ripon's tee went to Shopify as a
 * spec sheet with the crest stamped on the line drawing. Read off the file
 * NAME, so it also catches an entry already in the link book.
 */
function isNonPhotoImageUrl(url) {
  let file = String(url || "").toLowerCase();
  try {
    file = new URL(String(url)).pathname.toLowerCase().split("/").pop() || file;
  } catch {
    // Not a URL: test the raw string.
  }
  return /(^|[^a-z])(spec|specs|specsheet|spec.?sheet|size.?chart|size.?guide|sizing|measurements?|dimensions?|diagram|tech.?pack|tech.?flat|line.?art|sketch|template|blueprint)([^a-z]|$)/.test(file);
}

/*
 * Score an image URL by what its filename says about the shot. Suppliers encode
 * the view in the filename ("NL3600RedFlatFront8.jpg", "...ModelBack..."), and
 * the declared pixel width ("1200W-", "?width=1200") tells us which size to
 * take. Negative scores are dropped before anything is downloaded.
 */
function scoreImageUrl(url) {
  const name = url.toLowerCase();
  if (/(swatch|sprite|icon|logo|placeholder|thumb|favicon|badge|size.?chart)/.test(name)) return -1;
  if (isNonPhotoImageUrl(url)) return -1;
  /* Back and side views cannot take a front-chest logo. The face word sits
     between separators ("_flat_back-550x550h", "-backFlat", "FlatBack8"),
     never inside another word — "black" and "backpack" are not back views.
     Ripon's CT100617 search spent four of its eight vision verdicts on
     "_flat_back-" files this pattern let through. */
  if (/(modelback|model_back|flat_?back|back_?flat|[_-]back(?=[_\-.\d]|$)|back\d|modelside|model_side|-side-|detail)/.test(name)) return -1;
  // Payment and trust badges on distributor pages are never the garment.
  if (/\/(visa|mastercard|amex|american_express|discover|paypal)[^/]*\.(png|jpe?g|webp|gif)/.test(name)) return -1;

  /* Dimensions declared in the URL, when they are clearly too small, are a
     DISQUALIFICATION rather than a low score. Colour-swatch thumbnails name
     the colourway (midnight-navy_40x40.jpg), so once colour drives the
     ranking they outrank the real photograph and spend the whole vision
     budget on 40-pixel images. OpenCart caches end the size with a letter
     ("-80x80h"), and some CDNs fix only the width ("_273x0"). */
  const declaredSizes = [
    ...[...name.matchAll(/[_\-\/](\d{2,4})x(\d{2,4})[a-z]?(?:[_\-.]|$)/g)].flatMap((m) => [+m[1], +m[2]]),
    ...[...name.matchAll(/[_\-](\d{2,4})x0(?:[_\-.]|$)/g)].map((m) => +m[1]),
    ...[...name.matchAll(/[?&]width=(\d{2,4})/g)].map((m) => +m[1]),
    ...[...name.matchAll(/[_\-](\d{3,4})x(?:[_\-.]|$)/g)].map((m) => +m[1])
  ];
  if (declaredSizes.length && Math.max(...declaredSizes) < 400) return -1;
  if (/_(pico|icon|thumb|small|compact|medium)(?:[_\-.]|$)/.test(name)) return -1;
  // PrestaShop-style cart/home thumbnails are ~125px however they are named.
  if (/[\/-](cart|home|small)_default[\/.]/.test(name)) return -1;
  // Shopify theme chrome (menu backgrounds, arrows, badges) lives under
  // /assets/; product photography never does.
  if (/\/assets\//.test(name)) return -1;

  let score = 0;
  if (/flat.?front/.test(name)) score += 100;
  else if (/(flat|laydown|lay.?down|ghost|invisible.?man)/.test(name)) score += 70;
  else if (/model/.test(name)) score -= 40; // usable only as a last resort; vision will reject it
  if (/front/.test(name)) score += 20;

  const declared = Math.max(
    ...[...name.matchAll(/(?:^|[^a-z0-9])(\d{3,4})w(?:[^a-z0-9]|$)/g)].map((m) => +m[1]),
    ...[...name.matchAll(/[?&]width=(\d{3,4})/g)].map((m) => +m[1]),
    0
  );
  if (declared) score += Math.min(declared, 2000) / 100;
  return score;
}

/*
 * Vision cannot police style identity: NL3600 and NL3214 are both plain navy
 * tees, and a verifier looking at pixels passes either happily. A style number
 * in the image URL is therefore the strongest provenance available, and it
 * RANKS candidates first.
 *
 * It is no longer a requirement. Distributor CDNs name files after their own
 * SKUs, so demanding it rejected correct photos of the right garment in the
 * right colour and pushed 79% of built products onto a generated blank. A real
 * photo of a close-neighbour style is a better product image than an invented
 * garment, and the vision gate still enforces type, colour, decoration and
 * flat-front framing.
 */
function styleTokens(brandStyle) {
  const tokens = new Set();
  for (const word of String(brandStyle).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    if (!/\d/.test(word)) continue; // "next", "level" say nothing about identity
    if (word.length >= 3) tokens.add(word);
    // Letters BEFORE the digits are a brand prefix ("nl"3600), so the bare
    // number still identifies the style — suppliers often file it that way.
    // Letters AFTER the digits are part of the style ("cs410"LS is the long
    // sleeve of CS410), so the bare number must NOT be used or the wrong
    // garment matches.
    if (/^[a-z]*\d+$/.test(word)) {
      for (const run of word.match(/\d{3,}/g) || []) tokens.add(run);
    }
  }
  return [...tokens];
}

function matchesStyle(url, tokens) {
  if (!tokens.length) return true; // nothing to check against
  const flat = url.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return tokens.some((token) => flat.includes(token));
}

/*
 * Search engines land on whichever colourway ranks highest, so a lookup for a
 * navy tee routinely returns the right style in the wrong colour. Suppliers
 * encode the colourway in the filename ("NL3600_antiquegold_flat_front.jpg"),
 * so the sibling image can be addressed directly. These URLs are guesses: most
 * 404, and any that resolve still face the same vision check as everything
 * else, so a wrong guess costs a failed request and nothing more.
 */
const COLOR_ALIASES = {
  navy: ["navy", "truenavy", "midnightnavy", "navyblue"],
  black: ["black", "jetblack", "trueblack"],
  red: ["red", "truered", "classicred"],
  grey: ["grey", "gray", "heathergrey", "darkheathergrey"],
  gray: ["gray", "grey", "heathergray", "darkheathergray"],
  white: ["white", "truewhite"],
  royal: ["royal", "trueroyal", "royalblue"]
};

function colorVariants(garmentColor) {
  const base = String(garmentColor || "").toLowerCase().trim();
  if (!base) return [];
  const compact = base.replace(/[^a-z0-9]+/g, "");
  const words = base.split(/\s+/).filter(Boolean);
  const variants = new Set([compact, ...words]);
  for (const word of [...words, compact]) {
    for (const alias of COLOR_ALIASES[word] || []) variants.add(alias);
  }
  return [...variants].filter((value) => value.length >= 3).slice(0, 5);
}

function recoloredUrls(url, garmentColor, tokens) {
  const colors = colorVariants(garmentColor);
  if (!colors.length || !tokens.length) return [];
  const pattern = new RegExp(
    `((?:${tokens.join("|")})[-_])([a-z0-9%.\\s]{2,24}?)([-_](?:flat|front|back|model|laydown))`,
    "i"
  );
  if (!pattern.test(url)) return [];
  const out = new Set();
  for (const color of colors) out.add(url.replace(pattern, `$1${color}$3`));
  out.delete(url);
  return [...out].slice(0, 4);
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: { "user-agent": BROWSER_UA, accept: "text/html,application/xhtml+xml" },
    timeout: PAGE_TIMEOUT_MS,
    size: MAX_HTML_BYTES,
    redirect: "follow"
  });
  if (!response.ok) throw new Error(`page returned ${response.status}`);
  return response.text();
}

async function fetchImage(url) {
  const response = await fetch(url, {
    headers: { "user-agent": BROWSER_UA, accept: "image/*" },
    timeout: PAGE_TIMEOUT_MS,
    size: MAX_IMAGE_BYTES,
    redirect: "follow"
  });
  if (!response.ok) throw new Error(`image returned ${response.status}`);
  const type = String(response.headers.get("content-type") || "");
  if (!type.startsWith("image/")) throw new Error(`not an image (${type || "unknown type"})`);
  return response.buffer();
}

/* Readable text of a product page, table structure preserved: size charts
   live in <table> markup, so cells become "|"-separated columns and rows keep
   their line breaks — flattening everything to one line made the chart
   unrecoverable.

   JS-rendered storefronts (Shopify themes like nextlevelapparel.com) put the
   spec bullets in embedded product JSON instead of markup, so the fabric
   facts would vanish with the <script> tags. Harvest JSON-LD blocks and the
   longest "description" strings out of inline JSON FIRST, then strip. */
function htmlToText(html) {
  const source = String(html || "");

  const harvested = [];
  for (const match of source.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    harvested.push(match[1]);
  }
  const descriptions = [...source.matchAll(/"(?:description|body_html)"\s*:\s*"((?:[^"\\]|\\.){80,8000})"/gi)]
    .map((match) => {
      try {
        return JSON.parse(`"${match[1]}"`);
      } catch {
        return match[1];
      }
    })
    .sort((a, b) => b.length - a.length)
    .slice(0, 3);
  harvested.push(...descriptions);
  const meta = source.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']+)/i)?.[1];
  if (meta) harvested.push(meta);

  const strip = (fragment) =>
    String(fragment || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<\/(?:tr|h[1-6]|p|li|div)>/gi, "\n")
      .replace(/<\/(?:td|th)>/gi, " | ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/\\n/g, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&quot;/gi, '"')
      .replace(/&#0?39;|&apos;/gi, "'")
      .replace(/[ \t]+/g, " ")
      .replace(/\s*\n\s*/g, "\n")
      .trim();

  const pageText = strip(source);
  const extraText = harvested.map(strip).filter(Boolean).join("\n");
  return [pageText, extraText ? `\n--- embedded product data ---\n${extraText}` : ""].join("");
}

// Pull every plausible product image off a product page, best shot first.
async function imageCandidatesFromPage(pageUrl, pageTexts = null) {
  const html = await fetchText(pageUrl);
  if (pageTexts) pageTexts.set(pageUrl, htmlToText(html));
  const raw = new Set();

  for (const match of html.matchAll(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)/gi)) {
    raw.add(match[1]);
  }
  for (const match of html.matchAll(/<img[^>]+(?:data-)?src=["']([^"']+\.(?:jpg|jpeg|png|webp)[^"']*)/gi)) {
    raw.add(match[1]);
  }
  // Product galleries frequently keep the high-res set in inline JSON only, and
  // usually protocol-relative ("//cdn.host/…") with the slashes JSON-escaped,
  // so the protocol cannot be required here.
  for (const match of html.matchAll(/(?:https?:)?\\?\/\\?\/[^"'\s\\<>()]+?\.(?:jpg|jpeg|png)/gi)) {
    raw.add(match[0].replace(/\\/g, ""));
  }

  // score < 0 is a real disqualification (swatch, icon, back/side view). score
  // 0 just means the filename says nothing either way - which is the norm on
  // distributor CDNs - so those are kept as lower-ranked candidates. Requiring
  // score > 0 here harvested ZERO images from pages we had successfully read.
  return [...raw]
    .map((value) => absoluteUrl(value, pageUrl))
    .filter(Boolean)
    .map((url) => ({ url, score: scoreImageUrl(url) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.url);
}

/*
 * Ask the web where this style lives and what it looks like. The spec paragraph
 * is returned even when no usable photo is found — it is what lets the
 * generation fallback produce something close instead of a generic garment.
 */
async function searchSupplier({ brandStyle, garmentColor, productType, vendor }) {
  const openai = client();
  const colorPhrase = garmentColor ? ` in ${garmentColor}` : "";
  // The query that actually finds the garment is the one a buyer would type:
  // "<vendor> <garment type> <color>". When the department names a vendor,
  // that vendor's own product page is almost always in the top handful of
  // results for that query - far more reliably than searching by style
  // number, which customers often leave blank or misremember. The style
  // number, when present, narrows the query rather than leading it.
  const styleName = brandStyle && brandStyle !== vendor ? brandStyle : "";
  const searchQuery = [vendor, styleName, productType, garmentColor, "blank"].filter(Boolean).join(" ");
  const vendorPhrase = vendor
    ? ` The customer buys this garment from "${vendor}". Run the query above first - ${vendor}'s own website/catalog is almost always in the top 3-5 results. Prefer product pages on ${vendor}'s own domain over marketplaces or resellers. If the top results are all resellers, run a second search for "${vendor} official website ${productType || "catalog"}" to find ${vendor}'s own product page, and put it first in productPages. ALSO include one or two wholesale distributor or blank-apparel reseller product pages for the same garment as backup entries after ${vendor}'s page - distributors photograph blanks as flat/laydown front shots, which ${vendor}'s own marketing pages sometimes lack.`
    : "";
  const response = await openai.responses.create({
    model: SEARCH_MODEL,
    tools: [{ type: "web_search" }],
    input: `Search the web for: ${searchQuery}

Find the blank wholesale ${productType || "garment"}${styleName ? ` style "${styleName}"` : ""}${colorPhrase} on ${
      vendor ? `"${vendor}"'s website, ` : ""
    }the manufacturer's site or an authorised wholesale distributor (SanMar, S&S Activewear, alphabroder, Next Level Apparel, Richardson, Augusta, Carhartt, or the brand's own site).${vendorPhrase}${
      garmentColor
        ? `

COLOURWAY MATTERS MORE THAN ANYTHING ELSE HERE. The department ordered this style in ${garmentColor}. Many of these sites publish a SEPARATE page per colourway (…/unisex-cotton-t-shirt-navy, …?color=Navy). Return the page for ${garmentColor} — not the black, white or heather page for the same style. A page showing the right style in the wrong colour is close to useless, because the photo on it cannot be used. A two-tone colourway (navy front with caramel or white mesh, a contrasting brim) is the WRONG colour for a solid ${garmentColor} order unless ${garmentColor} itself names two colours.`
        : ""
    }

I need the plain product photo of the garment with NO decoration on it.

Return ONLY a JSON object and no other text:
{
  "productPages": ["product page URLs for this exact style${garmentColor ? ` IN ${garmentColor}` : ""}, best first, max 6"],
  "imageUrls": ["direct URLs ending in .jpg or .png showing this style${garmentColor ? ` in ${garmentColor}` : ""}, prefer a flat/laydown front view over a photo on a model, max 6"],
  "spec": "one paragraph describing exactly what this style looks like: silhouette and cut, neckline or collar, sleeve length, cuffs, placket and buttons, hem, pockets, fabric texture and weight, and how it hangs"
}

Only list URLs you actually saw in the search results. If you cannot confirm the style, use empty arrays but still write the best spec paragraph you can.`
  });

  const parsed = parseJsonLoose(response.output_text) || {};
  const clean = (list) =>
    (Array.isArray(list) ? list : [])
      .map((value) => absoluteUrl(value, "https://example.com"))
      .filter(Boolean)
      .slice(0, 4);

  return {
    productPages: clean(parsed.productPages),
    imageUrls: clean(parsed.imageUrls),
    spec: String(parsed.spec || "").trim()
  };
}

/*
 * The gate that makes this safe to publish. A search result asserting "this is
 * NL3600 in navy" is not evidence; the pixels are. Reject anything that is not
 * the right garment, the right colour, undecorated, and shot flat from the
 * front, because every one of those failures ends up on a customer listing.
 */
// "Navy/White", "Navy & Caramel", "Black - Charcoal" name a two-tone colourway.
function namesTwoColours(garmentColor) {
  return /[/&+]|\s-\s|\band\b/i.test(String(garmentColor || ""));
}

/*
 * The back photo of a garment, guessed from its verified front photo.
 * Suppliers publish the two as a pair that differs only in the face word:
 * "richardson_4332-navy-frontFlat.jpg" / "-backFlat.jpg",
 * "NL3600_midnightnavy_flat_front.jpg" / "_flat_back.jpg", "…FlatFront8" /
 * "…FlatBack8". Only the file name is changed, never the host or the query,
 * and every candidate still has to pass the vision check as a back view.
 */
function backUrlCandidates(frontUrl) {
  let parsed;
  try {
    parsed = new URL(String(frontUrl || ""));
  } catch {
    return [];
  }
  const parts = parsed.pathname.split("/");
  const file = parts.pop() || "";
  const swaps = [
    [/frontflat/gi, (m) => (m[0] === "F" ? "BackFlat" : "backFlat")],
    [/flat[_-]?front/gi, (m) => m.replace(/front/i, (f) => (f[0] === "F" ? "Back" : "back"))],
    [/([_-])front(?=[._-]|\d|$)/gi, (m, sep) => `${sep}back`],
    [/Front(?=[A-Z0-9._-]|$)/g, () => "Back"]
  ];
  const out = [];
  for (const [pattern, replace] of swaps) {
    const swapped = file.replace(pattern, replace);
    if (swapped !== file) {
      const url = new URL(parsed.toString());
      url.pathname = [...parts, swapped].join("/");
      // Some CDNs put the name in the path twice (sanmar /…/1200W-…Front8/1200W-…Front8.jpg).
      url.pathname = url.pathname.split("/").map((seg) => (seg === file.replace(/\.[^.]+$/, "") ? swapped.replace(/\.[^.]+$/, "") : seg)).join("/");
      if (!out.includes(url.toString())) out.push(url.toString());
    }
  }
  return out;
}

/*
 * `spec` is the maker's own description of the style, when the search found
 * one. Without it the gate judged kind by the name alone and refused the real
 * CT100617 photo as "wrong garment (saw hooded sweatshirt)" — the garment is
 * a hooded zip mock sweatshirt; "Rain Defender 1/4 Zip" is just what the
 * store calls it.
 */
async function verifyBlankPhoto(buffer, mimeType, { brandStyle, garmentColor, productType, productLabel, face = "front", spec = "" }) {
  const openai = client();
  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    response_format: { type: "json_object" },
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `This image is a candidate product photo for a blank garment that a fire department will have its logo embroidered onto.

Expected garment: ${productLabel || productType || "garment"}${brandStyle ? ` (style ${brandStyle})` : ""}${
              spec ? `\nWhat that style looks like, from the maker's catalogue: ${spec}` : ""
            }
Expected colour: ${garmentColor || "not specified — accept any colour"}
Expected view: the ${face} of the garment

Return JSON only:
{
  "garmentMatches": true|false,   // is this the expected KIND of garment? Judge by category, hood and sleeve length (t-shirt vs polo vs hoodie vs pants vs cap), never by how the name is worded: a "1/4 Zip Hoodie", a "hooded zip mock sweatshirt" and a "hoodie" are the same kind. When the catalogue description above is given, the photo matches if it shows that garment.
  "garmentSeen": "what garment is actually shown",
  "colourMatches": true|false,    // true if the expected colour was not specified
  "twoTone": true|false,          // true if parts of the garment are a different colour (mesh back, brim, panels, sleeves, trim)
  "colourSeen": "the garment's actual colour",
  "undecorated": true|false,      // false if the garment carries CUSTOMER decoration: an embroidered or printed crest, badge, lettering, name, number or graphic. The manufacturer's own sewn-on label, woven tab or small brand patch that every unit of the style ships with (Carhartt's pocket label, a Richardson side tab, a reflective brand mark on a cuff) is part of the blank garment and does NOT make it decorated.
  "decorationSeen": "what customer decoration is on it, if any — not the maker's label",
  "makerLabelSeen": "the manufacturer's own label or tab, if any",
  "photograph": true|false,       // false for a drawing, outline or technical flat, a spec sheet, a size or measurement chart, or any image with a table or paragraphs of text
  "shotType": "flat-front" | "flat-back" | "model" | "back" | "side" | "other",
  "backgroundClean": true|false,  // plain white or plain neutral studio background
  "singleGarment": true|false     // false if the image shows several garments, a colour grid, or a collage
}

colourMatches is about the WHOLE garment. A garment whose parts are different colours (a navy front with caramel, khaki or white mesh, a contrasting brim, raglan sleeves in another colour) does NOT match a single expected colour such as "Navy". It matches only when the expected colour itself names those colours (for example "Navy/Caramel" or "Navy/White").

"flat-front" means the garment alone, laid flat or on an invisible mannequin, photographed from the front; "flat-back" is the same, photographed from the back. A photo containing a human model is "model", never "flat-front". Ignore the manufacturer's own neck labels, care tags, woven brand labels and brand tabs anywhere on the garment — every blank ships with those, and they are not decoration.`
          },
          { type: "image_url", image_url: { url: `data:${mimeType};base64,${buffer.toString("base64")}` } }
        ]
      }
    ],
    max_tokens: 400
  });

  const parsed = parseJsonLoose(response.choices[0]?.message?.content) || {};
  const reasons = [];
  /* Asked only about garment, colour and view, the model passed Next Level's
     spec sheet — an outline tee beside a measurement table — as a flat-front
     Midnight Navy tee. It has to be a photograph first. */
  if (parsed.photograph !== true) reasons.push("not a photograph of the garment (a drawing, spec sheet or chart)");
  if (parsed.garmentMatches !== true) reasons.push(`wrong garment (saw ${parsed.garmentSeen || "something else"})`);
  if (parsed.colourMatches !== true) reasons.push(`wrong colour (saw ${parsed.colourSeen || "unknown"})`);
  /* Belt and braces: the model has passed a navy/caramel trucker as "Navy"
     when asked only about colour. A two-tone garment is refused unless the
     order itself names two colours. */
  else if (parsed.twoTone === true && !namesTwoColours(garmentColor)) reasons.push(`two-tone garment (saw ${parsed.colourSeen || "more than one colour"}), but the order is solid ${garmentColor}`);
  if (parsed.undecorated !== true) reasons.push(`already decorated (${parsed.decorationSeen || "artwork present"})`);
  const wantShot = face === "back" ? ["flat-back", "back"] : ["flat-front"];
  if (!wantShot.includes(parsed.shotType)) reasons.push(`${parsed.shotType || "unknown"} shot, not a flat ${face} view`);
  if (parsed.backgroundClean !== true) reasons.push("background is not a clean studio backdrop");
  if (parsed.singleGarment !== true) reasons.push("image shows more than one garment");

  return { usable: reasons.length === 0, reasons, seen: parsed };
}

// Put every base on the same square white canvas so a store mixing supplier
// photos and generated ones still looks like one catalogue.
async function normalizeBase(buffer) {
  const flat = await sharp(buffer).rotate().flatten({ background: "#ffffff" }).png().toBuffer();
  return frameGarment(flat, CANVAS);
}

async function tryCandidate(url, expectations, log) {
  const buffer = await fetchImage(url);
  const meta = await sharp(buffer).metadata();
  if (!meta.width || !meta.height || Math.min(meta.width, meta.height) < MIN_IMAGE_EDGE) {
    throw new Error(`too small (${meta.width || 0}x${meta.height || 0})`);
  }
  const verdict = await verifyBlankPhoto(buffer, `image/${meta.format === "jpg" ? "jpeg" : meta.format}`, expectations);
  if (!verdict.usable) throw new Error(verdict.reasons.join("; "));
  log(`accepted supplier photo: ${url}`);
  return normalizeBase(buffer);
}

/* One combination = one key, shared by the in-process cache, the durable link
   book, and the console's add-an-order-link endpoint. brandStyle falls back to
   the vendor; a product with neither keys on color+type alone, which is
   exactly the combination an operator-booked link resolves. */
function blankCacheKey(product) {
  const vendor = String(product.vendor || "").trim();
  const brandStyle = String(product.brandStyle || "").trim() || vendor;
  return `${vendor}|${brandStyle}|${product.garmentColor || ""}|${product.productType || ""}`.toLowerCase();
}

// The family word a type is booked under: "Snapback hat", "trucker cap" and
// "Hat" are one garment family, as are "T-shirt", "tee" and "shirt".
function typeFamily(productType) {
  const t = String(productType || "").toLowerCase();
  if (/\b(hat|hats|cap|caps|snapback|trucker|beanie|visor|headwear)\b/.test(t)) return /beanie/.test(t) ? "beanie" : "hat";
  if (/hood/.test(t)) return "hoodie";
  if (/crew|sweatshirt/.test(t)) return "sweatshirt";
  if (/polo/.test(t)) return "polo";
  if (/long\s*sleeve/.test(t)) return "long sleeve shirt";
  if (/\b(t-?shirt|tee|shirt)\b/.test(t)) return "shirt";
  return "";
}

/*
 * The same style under its other spelling. The store writes the Richardson
 * cap as R112 and the supplier as 112; the link book had a verified navy 112
 * photo, and a build that asked for R112 missed it, searched, rejected every
 * candidate and drew the hat instead. A leading brand-letter prefix is
 * dropped (R112 → 112, NL3600 → 3600); nothing is ever added.
 */
function styleAliases(brandStyle) {
  const s = String(brandStyle || "").trim();
  const out = [];
  const m = s.match(/^([A-Za-z]{1,3})(\d[\w.\-]*)$/);
  if (m) out.push(m[2]);
  return out;
}

function familyKeys(product) {
  const family = typeFamily(product.productType);
  const types = [...new Set([product.productType, family].filter(Boolean))];
  const styles = [String(product.brandStyle || "").trim(), ...styleAliases(product.brandStyle)].filter(Boolean);
  const keys = [];
  for (const brandStyle of styles) {
    for (const productType of types) keys.push(blankCacheKey({ ...product, brandStyle, productType }));
  }
  return [...new Set(keys)];
}

/*
 * The same garment under another spelling of its maker. The book is keyed on
 * the brand as the row typed it, and two departments rarely type it the same
 * way: Cochiti ordered "Zapped" BLKHWK, "YP Classics (Yupoong)" 6006 and
 * "First Tactical" 112501 and Dan uploaded a blank photo of each; Truckee
 * Meadows ordered "Zapped Headwear", "YP Classics" and "First Tactical
 * (Tactix)" the next day and every one missed the book - two were drawn by
 * the image model. The style number, colour and garment family are the
 * identity; the maker's name only has to share a real word, so a bare "112"
 * from another maker never borrows Richardson's photo.
 */
const VENDOR_NOISE = new Set(["the", "and", "inc", "llc", "ltd", "co", "company", "corp", "brand", "brands", "apparel", "headwear", "clothing", "sportswear", "by"]);

function vendorWords(vendor) {
  return new Set(
    String(vendor || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((word) => word.length >= 3 && !VENDOR_NOISE.has(word))
  );
}

function sameMaker(a, b) {
  const x = vendorWords(a);
  const y = vendorWords(b);
  // A row with no brand has only its style number to go on; that is enough.
  if (!x.size || !y.size) return true;
  for (const word of x) if (y.has(word)) return true;
  return false;
}

// "R112" and "112" are one style; every form it is written in, lowercase.
function styleForms(brandStyle) {
  const s = String(brandStyle || "").trim().toLowerCase();
  return new Set([s, ...styleAliases(s)].filter(Boolean));
}

function sameStyle(a, b) {
  const x = styleForms(a);
  for (const form of styleForms(b)) if (x.has(form)) return true;
  return false;
}

function sameGarmentType(a, b) {
  const x = String(a || "").trim().toLowerCase();
  const y = String(b || "").trim().toLowerCase();
  if (x === y) return true;
  const family = typeFamily(x);
  return Boolean(family) && typeFamily(y) === family;
}

/**
 * A verified entry for this style, colour and garment booked under another
 * spelling of the maker. `photoOnly` asks for an operator's uploaded photo
 * only (used when a web photo is already booked under the row's own key: the
 * person who orders the garment outranks the search). Null when none.
 */
async function findBookedByStyle(product, { photoOnly = false } = {}) {
  const style = String(product.brandStyle || "").trim();
  if (!style || style.toLowerCase() === String(product.vendor || "").trim().toLowerCase()) return null;
  const colour = String(product.garmentColor || "").trim().toLowerCase();
  const entries = await cachedSupplierLinks();
  let best = null;
  for (const [key, entry] of Object.entries(entries || {})) {
    if (!entry || entry.status !== "verified") continue;
    if (!entry.photoBlob && (photoOnly || !entry.imageUrl)) continue;
    const [vendor = "", brandStyle = "", garmentColor = "", productType = ""] = key.split("|");
    if (garmentColor !== colour || !sameStyle(brandStyle, style)) continue;
    if (!sameGarmentType(productType, product.productType) || !sameMaker(vendor, product.vendor)) continue;
    const rank = entry.photoBlob ? 2 : 1;
    if (!best || rank > best.rank) best = { key, entry, rank };
  }
  return best;
}

/** Drop every cached verdict for this style and colour, whatever the maker
    was called, so a photo booked under one spelling reaches a build that
    already looked the garment up under another. */
function clearCachedBlanksForStyle(product) {
  const style = String(product?.brandStyle || "").trim();
  const colour = String(product?.garmentColor || "").trim().toLowerCase();
  if (!style) return;
  for (const key of [...cache.keys()]) {
    const [, brandStyle = "", garmentColor = ""] = key.split("|");
    if (garmentColor === colour && sameStyle(brandStyle, style)) cache.delete(key);
  }
}

/** Drop one combination from the in-process cache, so a link the operator
    just booked is picked up by the next build without a restart. */
function clearCachedBlank(cacheKey) {
  cache.delete(cacheKey);
}

/** Drop the back verdict cached for one front photo (its URL or uploaded
    photo name), so a back photo booked after a build is used by the next. */
function clearCachedBack(frontUrl) {
  if (frontUrl) backCache.delete(frontUrl);
}

/*
 * Find a usable supplier photo for one style. Always resolves — a failure here
 * must never fail the onboarding run, it just falls back to generation.
 */
async function findSupplierBlank(product, { onLog } = {}) {
  const vendor = String(product.vendor || "").trim();
  // A named vendor with no style number is still searchable — "Richardson
  // trucker hat in navy" finds the catalog page; the vision gate then does the
  // exact-garment check the style tokens would otherwise have done.
  const brandStyle = String(product.brandStyle || "").trim() || vendor;
  const log = (message) => {
    if (onLog) onLog(message);
  };

  const empty = { imageBuffer: null, imageUrl: null, sourceUrl: null, spec: "", note: "" };
  const cacheKey = blankCacheKey(product);
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  const expectations = {
    brandStyle,
    vendor,
    garmentColor: product.garmentColor || "",
    productType: product.productType || "",
    productLabel: product.productLabel || ""
  };

  /* The durable link book first: a verified entry resolves the garment with
     ONE download - no web search, no vision spend - and makes the result
     identical on every build. A dead link (vendors reorganise CDNs) is marked
     stale for the repair queue and the live search below takes over. */
  let booked = null;
  try {
    booked = await lookupSupplierLink(cacheKey);
    /* The same garment is booked under whatever words the first order used
       ("hat"), and a later order that says "Snapback hat" missed the verified
       photo and fell through to an invented cap. A verified entry for the
       same vendor, style and colour under the garment's family word counts. */
    if (!booked || booked.status !== "verified") {
      for (const key of familyKeys(product)) {
        if (key === cacheKey) continue;
        const alt = await lookupSupplierLink(key);
        if (alt && alt.status === "verified" && (alt.imageUrl || alt.photoBlob)) {
          log(`link book: using the verified entry booked as "${key}"`);
          booked = alt;
          break;
        }
      }
    }
    /* Still nothing usable, or only a web photo: the same style, colour and
       garment may be booked under another spelling of the maker - and an
       operator's uploaded photo of it outranks any web photo. */
    if (!booked?.photoBlob) {
      const byStyle = await findBookedByStyle(product, { photoOnly: booked?.status === "verified" });
      if (byStyle) {
        log(`link book: using the verified entry booked as "${byStyle.key}" (same style, colour and garment under another spelling of the maker)`);
        booked = byStyle.entry;
      }
    }
  } catch (error) {
    log(`link book unavailable (${error.message}); using live search`);
  }
  // "unavailable" is a deliberate verdict (an agent or operator confirmed the
  // colorway is not made): stop searching for it on every build and go
  // straight to the generation fallback, keeping any spec the entry carries.
  if (booked?.status === "unavailable") {
    log(`link book: ${booked.reason || "combination marked unavailable"}; skipping search`);
    const result = {
      ...empty,
      spec: booked.spec || "",
      note: `Supplier photo marked unavailable (${booked.reason || "not made"}). Generated from specs instead.`
    };
    cache.set(cacheKey, result);
    return result;
  }
  /* A blank photo an operator uploaded on another department's row of this
     garment and colour (supplierPhotos.js). It is a photograph of the real
     blank, chosen by the person who orders it, so it outranks a web photo and
     needs no search, no vision check and no SUPPLIER_BLANKS switch. */
  if (booked?.status === "verified" && booked.photoBlob) {
    try {
      const buffer = await readSupplierPhoto(booked.photoBlob);
      if (!buffer) throw new Error("the uploaded photo is no longer in storage");
      const meta = await sharp(buffer).metadata();
      if (!meta.width || !meta.height || Math.min(meta.width, meta.height) < MIN_UPLOAD_EDGE) {
        throw new Error(`too small (${meta.width || 0}x${meta.height || 0})`);
      }
      const from = booked.photoFrom?.department || "another department";
      log(`link book hit: the blank photo uploaded for ${from}`);
      const result = {
        imageBuffer: await normalizeBase(buffer),
        imageUrl: null,
        photoBlob: booked.photoBlob,
        photoFrom: booked.photoFrom || null,
        sourceUrl: booked.sourceUrl || null,
        spec: booked.spec || "",
        facts: booked.facts || null,
        note: `Blank garment is the photo uploaded for ${from} (from the link book).`
      };
      cache.set(cacheKey, result);
      return result;
    } catch (error) {
      /* Without its photo the entry is what it was before the upload: a web
         photo if it had one, otherwise a stale entry for the repair queue. */
      const { photoBlob: _gone, photoFrom: _from, ...rest } = booked;
      booked = rest.imageUrl ? rest : { ...rest, status: "stale", staleReason: String(error.message || error) };
      log(`link book photo unusable (${error.message}); ${rest.imageUrl ? "trying its web photo" : "marking stale and re-searching"}`);
      saveSupplierLink(cacheKey, booked).catch(() => {});
    }
  }
  if (supplierBlanksEnabled() && booked?.status === "verified" && booked.imageUrl) {
    try {
      /* A booked entry is trusted without a vision check, so a spec sheet
         booked by mistake would be reused on every build. Retire it and
         search again. */
      if (isNonPhotoImageUrl(booked.imageUrl)) throw new Error("the booked image is a spec sheet or chart, not a photo of the garment");
      const buffer = await fetchImage(booked.imageUrl);
      const meta = await sharp(buffer).metadata();
      if (!meta.width || !meta.height || Math.min(meta.width, meta.height) < MIN_IMAGE_EDGE) {
        throw new Error(`too small (${meta.width || 0}x${meta.height || 0})`);
      }
      log(`link book hit: ${booked.imageUrl}`);
      const result = {
        imageBuffer: await normalizeBase(buffer),
        imageUrl: booked.imageUrl,
        sourceUrl: booked.sourceUrl || null,
        spec: booked.spec || "",
        facts: booked.facts || null,
        note: `Blank garment is the supplier's own photo of ${brandStyle} (from the link book).`
      };
      cache.set(cacheKey, result);
      return result;
    } catch (error) {
      log(`link book entry is dead (${error.message}); marking stale and re-searching`);
      saveSupplierLink(cacheKey, { ...booked, status: "stale", staleReason: String(error.message || error) }).catch(() => {});
    }
  }

  /* An entry with a source page but no verified photo - operator-booked from
     the console, or a verified photo gone stale - still supplies the ordering
     link. It is the ONLY way a product whose form never stated a vendor or
     style gets a source page, so it must be consulted before those bail-outs. */
  const bookedSourceOnly = booked?.sourceUrl
    ? {
        ...empty,
        sourceUrl: booked.sourceUrl,
        spec: booked.spec || "",
        note: `Order link for this garment/color came from the link book${booked.vendor ? ` (${booked.vendor})` : ""}. No supplier photo on file - generated from specs instead.`
      }
    : null;

  if (!brandStyle) {
    const result = bookedSourceOnly || { ...empty, note: "No vendor or brand/style number stated, so no supplier photo could be looked up." };
    if (bookedSourceOnly) log(`link book: order link on file for this garment/color (${booked.sourceUrl})`);
    cache.set(cacheKey, result);
    return result;
  }
  if (!supplierBlanksEnabled()) {
    const result = bookedSourceOnly || { ...empty, note: "Supplier photo lookup is disabled (SUPPLIER_BLANKS=off)." };
    cache.set(cacheKey, result);
    return result;
  }

  let result;
  try {
    const found = await searchSupplier(expectations);
    log(
      `search returned ${found.productPages.length} product page${found.productPages.length === 1 ? "" : "s"}, ` +
        `${found.imageUrls.length} direct image URL${found.imageUrls.length === 1 ? "" : "s"}` +
        (found.productPages.length ? ` (first: ${found.productPages[0]})` : "")
    );
    const rejected = [];
    const tokens = styleTokens(brandStyle);
    // The gate compares each photo against the maker's description of the
    // style, so the KIND check is about the garment and not its store name.
    const gate = { ...expectations, spec: found.spec || "" };

    // Style identity normally has to come from the image FILENAME (vision
    // cannot tell NL3600 from NL3214). But when the department named the
    // vendor and a product page sits on that vendor's OWN domain, the page is
    // the provenance: everything on nextlevelapparel.com/products/<style> IS
    // that style, even though their CDN filenames never contain "3600". Those
    // images skip the filename check; the vision gate still verifies garment
    // type, colour, decoration, and flat-front framing.
    const vendorFlat = vendor.toLowerCase().replace(/[^a-z0-9]/g, "");
    const isVendorHost = (pageUrl) => {
      if (!vendorFlat || vendorFlat.length < 5) return false;
      try {
        const host = new URL(pageUrl).hostname.toLowerCase().replace(/[^a-z0-9]/g, "");
        return host.includes(vendorFlat);
      } catch {
        return false;
      }
    };

    // Images harvested from a product page we fetched ourselves come first:
    // their provenance is verifiable. A bare image URL the search model handed
    // back is the weakest input, so it is only tried once pages are exhausted.
    const candidates = [];
    const vendorPageUrls = new Set();
    const pageTexts = new Map();
    const candidateSource = new Map();
    // The vendor's own pages are read first: their images enter the candidate
    // list ahead of reseller shots at equal rank, and the facts page (fabric
    // bullets, size chart) resolves to the vendor's page whenever one loaded.
    const pagesToRead = [...found.productPages].sort((a, b) => Number(isVendorHost(b)) - Number(isVendorHost(a)));
    for (const pageUrl of pagesToRead) {
      try {
        const fromPage = await imageCandidatesFromPage(pageUrl, pageTexts);
        candidates.push(...fromPage);
        for (const url of fromPage) {
          if (!candidateSource.has(url)) candidateSource.set(url, pageUrl);
        }
        if (isVendorHost(pageUrl)) for (const url of fromPage) vendorPageUrls.add(url);
      } catch (error) {
        log(`could not read ${pageUrl}: ${error.message}`);
      }
    }
    candidates.push(
      ...found.imageUrls
        .map((url) => ({ url, score: scoreImageUrl(url) }))
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((item) => item.url)
    );

    /* The style tokens in a filename RANK candidates; they no longer veto them.
       Vendor CDNs name files after their own SKUs - Richardson's 168 cap ships
       as richardson_2130-navy-front.jpg - so demanding the style number in the
       filename discarded ~20 correct front-view photos of the right cap in the
       right colour and sent the build to a generated garment instead. Across
       the first three stores that left 79% of products on an invented blank.

       The vision gate below is the real check (right garment type, right
       colour, undecorated, flat front view), and it runs on every candidate in
       rank order. A real photo of a neighbouring style beats an imagined one. */
    const provenance = (url) => {
      if (matchesStyle(url, tokens)) return 0; // the filename names the style
      if (vendorPageUrls.has(url)) return 1; // the vendor's own product page
      if (candidateSource.has(url)) return 2; // a product page we fetched and read
      return 3; // a bare image URL the search model volunteered
    };

    /* Colour outranks provenance. A style page carries every colourway, so the
       first six candidates by style alone were six photos of the same cap in
       black, brown and charcoal - each an instant "wrong colour" rejection -
       while the navy one sat further down the list untried. The URL almost
       always names the colourway (168_Navy_FRONT.jpg), so matching it first
       spends the vision budget on photos that can actually pass. */
    const colorTokens = String(expectations.garmentColor || "")
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((token) => token.length > 2);
    const namesColor = (url) => {
      if (!colorTokens.length) return false;
      const name = url.toLowerCase();
      return colorTokens.every((token) => name.includes(token));
    };
    const rank = (url) => (namesColor(url) ? 0 : 4) + provenance(url);

    // Stable sort: within a rank, page order and URL score still decide.
    const identified = [...new Set(candidates)].sort((a, b) => rank(a) - rank(b));
    const named = identified.filter((url) => provenance(url) === 0).length;
    const coloured = identified.filter(namesColor).length;
    log(
      `${identified.length} candidate photos for ${brandStyle} ` +
        `(${named} name the style, ${coloured} name the colour ${expectations.garmentColor || "-"})`
    );

    /* The budget that matters is VISION checks - they are the slow, paid part.
       A dead download (404, tiny site asset, not an image) used to consume one
       of the 8 shortlist slots anyway, so a page cluttered with chrome images
       could exhaust the budget before a real photo was ever judged. Downloads
       are cheap: try up to 24 of them, but spend at most 8 vision verdicts. */
    /* One page must not monopolise the try list. A manufacturer's page often
       carries six model shots of the wrong colourways; ranked globally they
       fill the whole budget before a distributor's flat-front photo of the
       SAME garment further down ever gets judged. Interleaving by source page
       keeps the rank order within each page but spreads attempts across
       pages. */
    const byPage = new Map();
    for (const url of identified) {
      const key = candidateSource.get(url) || "search-results";
      if (!byPage.has(key)) byPage.set(key, []);
      byPage.get(key).push(url);
    }
    const interleaved = [];
    const queues = [...byPage.values()];
    while (interleaved.length < identified.length) {
      let advanced = false;
      for (const queue of queues) {
        if (queue.length) {
          interleaved.push(queue.shift());
          advanced = true;
        }
      }
      if (!advanced) break;
    }

    let imageBuffer = null;
    let imageUrl = null;
    let visionSpent = 0;
    const shortlist = interleaved.slice(0, 24);
    for (const url of shortlist) {
      if (visionSpent >= 8) break;
      // Whether a vision verdict was actually spent on this one: a dead
      // download or a thumbnail says nothing about the garment.
      let judged = false;
      try {
        const buffer = await fetchImage(url);
        const meta = await sharp(buffer).metadata();
        if (!meta.width || !meta.height || Math.min(meta.width, meta.height) < MIN_IMAGE_EDGE) {
          throw new Error(`too small (${meta.width || 0}x${meta.height || 0})`);
        }
        visionSpent++;
        judged = true;
        const verdict = await verifyBlankPhoto(buffer, `image/${meta.format === "jpg" ? "jpeg" : meta.format}`, gate);
        if (!verdict.usable) throw new Error(verdict.reasons.join("; "));
        log(`accepted supplier photo: ${url}`);
        imageBuffer = await normalizeBase(buffer);
        imageUrl = url;
        break;
      } catch (error) {
        rejected.push({ text: `${url.split("/").pop()} — ${error.message}`, judged });
        log(`rejected ${url}: ${error.message}`);
      }
    }

    // Right style, wrong colourway: address the correct colour's file directly.
    // Each guessed URL inherits its parent's source page, so the "order this
    // blank" link points at the page the photo actually came from.
    if (!imageBuffer) {
      const recoloredFrom = new Map();
      for (const url of shortlist) {
        for (const alt of recoloredUrls(url, expectations.garmentColor, tokens)) {
          if (!recoloredFrom.has(alt)) recoloredFrom.set(alt, candidateSource.get(url) || null);
        }
      }
      for (const url of [...recoloredFrom.keys()].slice(0, 5)) {
        try {
          imageBuffer = await tryCandidate(url, gate, log);
          imageUrl = url;
          if (recoloredFrom.get(url) && !candidateSource.has(url)) candidateSource.set(url, recoloredFrom.get(url));
          log(`recovered the correct colourway by URL: ${url}`);
          break;
        } catch (error) {
          log(`recolour attempt failed ${url}: ${error.message}`);
        }
      }
    }

    // The listing's fabric bullets and size chart come from the page the
    // accepted photo lives on (or the best product page found). Extraction is
    // best-effort: description generation works without it, so a failure here
    // never fails the product.
    const factsPage = (imageUrl && candidateSource.get(imageUrl)) || pagesToRead.find((url) => pageTexts.has(url)) || null;
    let facts = null;
    if (factsPage && pageTexts.get(factsPage)) {
      try {
        facts = await extractSupplierFacts(pageTexts.get(factsPage), {
          brandStyle,
          productType: product.productType || ""
        });
        const chartNote = facts.sizeChart ? `size chart (${facts.sizeChart.rows.length} rows)` : "no size chart";
        log(`supplier page facts from ${factsPage}: ${facts.fabric.length} fabric spec${facts.fabric.length === 1 ? "" : "s"}, ${chartNote}`);
      } catch (error) {
        log(`supplier fact extraction failed (${error.message}); continuing without page facts`);
      }
    }

    /* The reason Dan reads is the first verdict a photo actually got, not
       the first thumbnail too small to judge: Ripon's CT100617 entry said
       "273x273 too small" while the real rejection was the pocket label. */
    const headline = rejected.find((r) => r.judged) || rejected[0];
    result = {
      imageBuffer,
      imageUrl,
      sourceUrl: factsPage || pagesToRead[0] || null,
      spec: found.spec,
      facts,
      note: imageBuffer
        ? `Blank garment is the supplier's own photo of ${brandStyle}.`
        : rejected.length
          ? `No usable supplier photo for ${brandStyle} (${rejected.length} candidate${
              rejected.length === 1 ? "" : "s"
            } rejected: ${headline.text}). Generated from fetched specs instead.`
          : `No supplier photo found online for ${brandStyle}. Generated from fetched specs instead.`
    };

    /* Write what this search learned into the durable book, best-effort. A
       success becomes a verified entry every later build reuses for free; a
       completed-but-empty search becomes a "failed" entry - the work queue
       the seeding/repair agents pull from. A thrown search (transient network
       or model error, the catch below) records nothing: a hiccup must not
       queue agent work or shadow a combo that would resolve fine tomorrow. */
    const bookEntry = imageBuffer
      ? {
          ...expectations,
          status: "verified",
          imageUrl,
          sourceUrl: result.sourceUrl,
          spec: result.spec || "",
          facts,
          verifiedAt: new Date().toISOString(),
          source: "build"
        }
      : booked?.status === "verified" || booked?.status === "stale" || booked?.status === "unavailable" || booked?.status === "operator"
        ? null // keep stale URLs, deliberate "unavailable" verdicts, and operator-booked order links; don't bury them under "failed"
        : {
            ...expectations,
            status: "failed",
            failReason: result.note,
            // What the style looks like is still worth keeping: it is what
            // the drawn fallback and the repair queue work from.
            spec: result.spec || "",
            failedAt: new Date().toISOString(),
            source: "build"
          };
    if (bookEntry) saveSupplierLink(cacheKey, bookEntry).catch((error) => log(`link book write failed: ${error.message}`));
  } catch (error) {
    log(`supplier lookup failed for ${brandStyle}: ${error.message}`);
    result = { ...empty, note: `Supplier lookup failed for ${brandStyle} (${error.message}). Generated instead.` };
  }

  // A search that found no photo still ships the operator-booked order link.
  if (!result.imageBuffer && !result.sourceUrl && bookedSourceOnly) {
    result = { ...result, sourceUrl: bookedSourceOnly.sourceUrl, note: `${result.note} An order link for this garment/color is on file in the link book.`.trim() };
  }

  cache.set(cacheKey, result);
  return result;
}

/*
 * "Look up any garment": whatever the operator types — "Independent SS4500",
 * "carhartt k87 pocket tee", "5.11 72318" — becomes the facts a product row
 * needs (brand, the manufacturer's style code, a plain type, sizes, colours)
 * from a web search of the manufacturer or a wholesale distributor. Facts
 * only, never a guess presented as found: an unconfirmed answer says so.
 */
const GARMENT_TYPES = [
  "T-shirt",
  "Long Sleeve Shirt",
  "Tank Top",
  "Hoodie",
  "Sweatshirt",
  "Quarter Zip",
  "Polo",
  "Job Shirt",
  "Class B Shirt",
  "Jacket",
  "Vest",
  "Pants",
  "Shorts",
  "Hat",
  "Beanie",
  "Bag",
  "Other"
];

/* Talls the way the store writes them: "Tall XXL", "XL Tall", "2XL-Tall",
   "Tall L" → 2XLT, XLT, 2XLT, LT. Anything else is returned unchanged. */
const TALL_BASE = { L: "L", XL: "XL", XXL: "2XL", "2XL": "2XL", XXXL: "3XL", "3XL": "3XL", XXXXL: "4XL", "4XL": "4XL" };
function tallSize(size) {
  const m = String(size || "").trim().match(/^(?:tall[\s-]*([a-z0-9]+)|([a-z0-9]+)[\s-]*tall)$/i);
  if (!m) return size;
  const base = TALL_BASE[(m[1] || m[2]).toUpperCase()];
  return base ? `${base}T` : size;
}

async function lookupGarment(query) {
  const q = String(query || "").trim().slice(0, 200);
  if (!q) throw new Error("Type a brand and style, for example Independent SS4500.");
  const openai = client();
  const response = await openai.responses.create({
    model: SEARCH_MODEL,
    tools: [{ type: "web_search" }],
    input: `A fire-department uniform store needs to add this blank garment: "${q}".

Search the web for it on the manufacturer's own site or a wholesale distributor (SanMar, S&S Activewear, alphabroder, the brand's site) and identify the exact style.

Return ONLY a JSON object, no other text:
{
  "found": true|false,
  "brand": "the manufacturer, e.g. Independent Trading Co.",
  "styleNumber": "the manufacturer's style code exactly as they write it, e.g. SS4500",
  "name": "the short product name without the brand, e.g. Midweight Hooded Sweatshirt",
  "type": one of ${JSON.stringify(GARMENT_TYPES)},
  "sizes": ["every size it is sold in, smallest first, e.g. XS, S, M, L, XL, 2XL, 3XL; toddler: 2T, 3T, 4T; hats: OSFA or S/M, L/XL"],
  "colors": ["the colour names the manufacturer sells it in, up to 40"],
  "productPage": "the URL you read this from",
  "note": "one short sentence if anything is uncertain"
}

Only report what the search results show. If you cannot identify one exact style, set "found": false and fill in what you can.`
  });
  const parsed = parseJsonLoose(response.output_text) || {};
  const text = (v, n = 120) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
  const listOf = (v, n) => (Array.isArray(v) ? v : []).map((x) => text(x, 40)).filter(Boolean).slice(0, n);
  const type = GARMENT_TYPES.find((t) => t.toLowerCase() === text(parsed.type).toLowerCase()) || "Other";
  return {
    found: parsed.found === true && Boolean(text(parsed.styleNumber)),
    brand: text(parsed.brand, 80),
    styleNumber: text(parsed.styleNumber, 40).toUpperCase().replace(/\s+/g, ""),
    name: text(parsed.name, 120),
    type,
    // The store writes talls as LT, XLT, 2XLT ("Tall L" on Carhartt's site).
    // One-size hats are OSFA in the store, whatever the maker calls it (OSFM, One Size).
    sizes: [
      ...new Set(
        listOf(parsed.sizes, 20).map((size) =>
          /^(osfm|osfa|os|one size( fits (all|most))?)$/i.test(size) ? "OSFA" : tallSize(size)
        )
      )
    ],
    colors: listOf(parsed.colors, 40),
    productPage: /^https?:\/\//i.test(text(parsed.productPage, 500)) ? text(parsed.productPage, 500) : "",
    note: text(parsed.note, 300)
  };
}

/*
 * A real back photo for a garment whose front came from a supplier. The back
 * used to be the image model turning the front photo around, always — a
 * plausible garment, never a photograph. Order:
 *   1. a verified back already on the link book entry (one download);
 *   2. the front photo's file name with the face word swapped, each candidate
 *      checked by vision as a flat back view of the same garment and colour;
 * A verified back is written to the link book entry that holds the front, so
 * every later department gets it in one download; a miss is recorded too, so
 * the same pair is not re-checked on every build. Never throws.
 */
const backCache = new Map();

async function findSupplierBack(product, { frontUrl = "", onLog } = {}) {
  const log = (message) => {
    if (onLog) onLog(message);
  };
  if (!frontUrl) return null;
  if (backCache.has(frontUrl)) return backCache.get(frontUrl);

  // The book entry that holds this front photo, under any of its keys. The
  // front is a web URL or the name of an uploaded photo (supplierPhotos.js).
  let entryKey = "";
  let entry = null;
  try {
    for (const key of [blankCacheKey(product), ...familyKeys(product)]) {
      const e = await lookupSupplierLink(key);
      if (e && (e.imageUrl === frontUrl || e.photoBlob === frontUrl)) {
        entryKey = key;
        entry = e;
        break;
      }
    }
  } catch {
    // No book: the candidates below still work, nothing is remembered.
  }

  const done = (result) => {
    backCache.set(frontUrl, result);
    return result;
  };

  // The back photo an operator uploaded for this garment and colour.
  if (entry?.backPhotoBlob) {
    try {
      const buffer = await readSupplierPhoto(entry.backPhotoBlob);
      if (!buffer) throw new Error("the uploaded photo is no longer in storage");
      log(`link book hit (back): the blank photo uploaded for ${entry.backPhotoFrom?.department || "another department"}`);
      return done({ imageBuffer: await normalizeBase(buffer), imageUrl: null, photoBlob: entry.backPhotoBlob, photoFrom: entry.backPhotoFrom || null });
    } catch (error) {
      log(`link book back photo unusable (${error.message}); re-checking`);
    }
  }
  // An uploaded front has no supplier CDN to derive a back address from.
  if (!supplierBlanksEnabled() || !/^https?:\/\//i.test(frontUrl)) return done(null);

  if (entry?.backStatus === "verified" && entry.backImageUrl) {
    try {
      const buffer = await fetchImage(entry.backImageUrl);
      log(`link book hit (back): ${entry.backImageUrl}`);
      return done({ imageBuffer: await normalizeBase(buffer), imageUrl: entry.backImageUrl });
    } catch (error) {
      log(`link book back photo is dead (${error.message}); re-checking`);
    }
  }
  if (entry?.backStatus === "none" && entry.backCheckedFrom === frontUrl) return done(null);

  const expectations = {
    brandStyle: String(product.brandStyle || "").trim() || String(product.vendor || "").trim(),
    vendor: String(product.vendor || "").trim(),
    garmentColor: product.garmentColor || "",
    productType: product.productType || "",
    productLabel: product.productLabel || "",
    face: "back",
    spec: entry?.spec || ""
  };
  const rejected = [];
  for (const url of backUrlCandidates(frontUrl)) {
    try {
      const buffer = await fetchImage(url);
      const meta = await sharp(buffer).metadata();
      if (!meta.width || !meta.height || Math.min(meta.width, meta.height) < MIN_IMAGE_EDGE) throw new Error(`too small (${meta.width || 0}x${meta.height || 0})`);
      const verdict = await verifyBlankPhoto(buffer, `image/${meta.format === "jpg" ? "jpeg" : meta.format}`, expectations);
      if (!verdict.usable) throw new Error(verdict.reasons.join("; "));
      log(`accepted supplier back photo: ${url}`);
      if (entryKey) saveSupplierLink(entryKey, { ...entry, backImageUrl: url, backStatus: "verified", backCheckedFrom: frontUrl }).catch(() => {});
      return done({ imageBuffer: await normalizeBase(buffer), imageUrl: url });
    } catch (error) {
      rejected.push(`${url.split("/").pop()}: ${error.message}`);
    }
  }
  if (rejected.length) log(`no supplier back photo (${rejected.slice(0, 3).join(" | ")})`);
  if (entryKey) saveSupplierLink(entryKey, { ...entry, backStatus: "none", backCheckedFrom: frontUrl }).catch(() => {});
  return done(null);
}

module.exports = {
  blankCacheKey,
  findSupplierBack,
  lookupGarment,
  GARMENT_TYPES,
  backUrlCandidates,
  familyKeys,
  typeFamily,
  clearCachedBlank,
  clearCachedBlanksForStyle,
  clearCachedBack,
  findSupplierBlank,
  findBookedByStyle,
  sameMaker,
  MIN_UPLOAD_EDGE,
  // exported for tests
  scoreImageUrl,
  isNonPhotoImageUrl,
  verifyBlankPhoto,
  imageCandidatesFromPage,
  styleTokens,
  matchesStyle
};
