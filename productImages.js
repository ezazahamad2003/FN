/* -----------------------------------------------------------------------------
   Product image production — the ONE place a decorated garment photo is made.

   Used by the store builder (intakeBuild.js) — the single producer of every
   decorated product photo a store ships.

   ONE model call per face: the blank garment photo, the artwork files, and a
   plain instruction saying where each mark goes.

   This replaced a measure-then-composite pipeline that asked vision to return
   the garment's box, its width in inches, and a rectangle per spot, then
   placed artwork inside those numbers. The measurements were not reliable
   enough to build on — on one hoodie the garment was reported at 88% of the
   canvas against a true 64%, and spot boxes came back so tight that a 4-inch
   crest was rendered at 1.4 inches. Each estimate then fed the next, so the
   errors compounded into artwork that was the wrong size on a real order.

   Telling the model where the logo goes, in words, and letting it place the
   mark produces better images than measuring for it did.
   -------------------------------------------------------------------------- */

const sharp = require("sharp");
const { editImage } = require("./azureOpenai");

// The customer picks a size tier on the intake form. It is their instruction,
// not a measurement, so it travels as the words a decorator would use.
//
// The words are not a ruler, so every size here was measured, not assumed:
// the same Ripon rows, logos and supplier photos through the real pipeline at
// the 2000px production size, logo width against the garment's body.
//
// Small: the model holds a strong prior for a chest crest. "About 3 inches",
// "2.5 inches", "one sixth of the chest" and "smaller than a usual crest" all
// came back the size of "about the size of a chest crest". A coin moves it:
// this phrasing is ~18% under "pocket-sized … 2 inches", the chest size the
// store wants ("1.25 inches" overshot to ~28%).
// Large: a fraction of the torso is what the model follows; an inch figure
// ("8 inches") did not move it. Against "half" (back text ~72% of the torso),
// "a third" came out ~21% smaller (five renders), "a little under a third"
// ~22% and "a quarter" ~28%. The store signed off on ~20% from the live
// Ripon backs.
// Expect ±5% render to render; one image is not a measurement.
const TIER_PHRASE = {
  small: "very small — a little crest about 1.5 inches wide, no bigger than a coin",
  standard: "a medium size",
  large: "about a third as wide as the torso, with wide plain fabric showing all around it"
};

// Shorts keep the larger leg mark: the store judged the leg mark right at
// "pocket-sized … 2 inches" and the chest one too big at the same words.
const SMALL_ON_LEG = "small — a pocket-sized crest about 2 inches wide";
const LEG_PLACEMENT = /\b(legs?|thigh)\b/i;

function tierPhrase(tier, label = "") {
  const value = String(tier || "").toLowerCase();
  const small = LEG_PLACEMENT.test(String(label)) ? SMALL_ON_LEG : TIER_PHRASE.small;
  if (value.startsWith("custom")) {
    const inches = (value.match(/(\d+(?:\.\d+)?)/) || [])[1];
    return inches ? "about " + inches + " inches wide" : small;
  }
  if (value.startsWith("large")) return TIER_PHRASE.large;
  if (value.startsWith("standard")) return TIER_PHRASE.standard;
  return small;
}

// Where on its face a mark sits, for spots whose name alone leaves the model
// to choose. Given only a size, "center back" came out low on the back, its
// top ~6.5 inches under the collar (~22% of a tee's length); the store wants
// it about 4 inches down. Measured on Ripon's and Foresthill's tees at 2000px:
// "a hand's width" put the top at 3.9-4.4 inches over five renders, "about
// 4 inches" at 4.1-5.1, and neither moved the signed-off width. On a hoodie it
// lifts the graphic to just under the hood rather than behind it.
const BACK_POSITION = "high on the upper back, its top edge about a hand's width below the collar";

function positionPhrase(label) {
  return /\bcent(er|re) back\b/i.test(String(label)) ? BACK_POSITION : "";
}

function finishPhrase(method) {
  if (/embroider/i.test(method)) return "embroidered";
  if (/patch/i.test(method)) return "a sewn-on patch";
  if (/heat\s*transfer/i.test(method)) return "heat pressed";
  return "screen printed";
}


/* -----------------------------------------------------------------------------
   Artwork preparation.

   The image model reads the logo file in order to reproduce it. When it cannot
   read the mark it does not fail - it INVENTS a plausible logo, a different
   one each time, so the failure is silent, unrepeatable, and ships a fake
   department badge to a customer. One 300x161 department logo came back across
   four runs as "DEUS", "ONE", "BANDIT OUTDOORS" and "Callaway Golf".

   Two things make a mark unreadable, and TRANSPARENCY is the bigger one. A
   logo on an alpha background failed even at 1024px; the identical file
   flattened onto white reproduced its script and strapline exactly. Low
   resolution compounds it, so small artwork is also upscaled - that adds no
   information, but it puts the detail that exists at a scale the model can
   resolve.

   Flattening has one inverse risk: ink the colour of the ground disappears
   into it. White is the ground the model reads best, so it stays the ground
   whenever the logo has no white ink to lose; a logo that does carry white ink
   goes onto the garment's own colour instead (see groundFor).
   -------------------------------------------------------------------------- */
const MIN_ARTWORK_EDGE = 1024;
const WHITE_GROUND = "#ffffff";
// Stands in for the cloth when its colour cannot be read off the blank (a
// photo that is pure white throughout, or one that will not decode).
const DARK_GROUND = "#1f2430";
// Ink within this many levels of white on every channel is white ink. Tight on
// purpose: silver and light grey (#c0c0c0) read on white and must not count,
// and resizing sharpens their edges some 25 levels past their own colour.
const SAME_AS_WHITE = 32;
// The share of light ink (any hue) at which a logo reads poorly on white.
const MOSTLY_LIGHT = 0.45;
// A share of the ink this small is a highlight or an anti-aliased rim, not a
// part of the logo anyone would miss.
const NEGLIGIBLE_INK = 0.015;

async function prepareArtwork(buffer, garmentColor) {
  try {
    const meta = await sharp(buffer).metadata();
    const longEdge = Math.max(meta.width || 0, meta.height || 0);
    const needsUpscale = Boolean(longEdge) && longEdge < MIN_ARTWORK_EDGE;
    if (!needsUpscale && !meta.hasAlpha) return buffer;

    const portrait = (meta.height || 0) > (meta.width || 0);
    const onBackground = async (background) => {
      let pipe = sharp(buffer);
      if (needsUpscale) {
        pipe = pipe.resize({
          [portrait ? "height" : "width"]: MIN_ARTWORK_EDGE,
          fit: "inside",
          kernel: "lanczos3"
        });
      }
      if (!meta.hasAlpha) return pipe.png().toBuffer();
      /* Laid over a canvas of the ground rather than flattened in place: a
         black-and-white logo saved as a greyscale PNG stays greyscale through
         flatten(), which turned a green ground into a grey one. */
      const sized = await pipe.png().toBuffer({ resolveWithObject: true });
      return sharp({ create: { width: sized.info.width, height: sized.info.height, channels: 3, background } })
        .composite([{ input: sized.data }])
        .removeAlpha()
        .png()
        .toBuffer();
    };

    // Awaited here so a file that fails mid-decode lands in the catch below.
    if (!meta.hasAlpha) return await onBackground(WHITE_GROUND);
    return await onBackground(await groundFor(buffer, garmentColor));
  } catch {
    // An unreadable file is the edit endpoint's problem to report, not ours.
    return buffer;
  }
}

/*
 * The ground a transparent logo is flattened onto: white, unless the logo has
 * ink a white ground would hide, and then the garment's own colour.
 *
 * This used to ask only "is the logo MOSTLY light?" before leaving white. A
 * logo with white ink in the minority - a crest in colour with the department
 * name in white, black line art round a white-filled mascot - failed that
 * test and went onto white. Its white strokes were gone before the model saw
 * the file, and on a dark garment the white ground came back as a white patch
 * behind the mark. Any white ink worth the name now moves the logo off white,
 * however much other ink sits beside it. The older test still stands beside
 * it for logos drawn mostly in a light colour that is not white - yellow,
 * gold, a pale tint - which read poorly on white too.
 *
 * The garment's colour is the ground even when some ink matches the cloth
 * (black line art on a black hoodie): that ink is lost on the real garment
 * too. Measured on a light grey hoodie, a darker stand-in ground was drawn as
 * a navy patch; the cloth's own colour was not.
 */
async function groundFor(buffer, garmentColor) {
  const ink = await lightInkOf(buffer);
  const leaveWhite = ink.white >= NEGLIGIBLE_INK || ink.light > MOSTLY_LIGHT;
  return leaveWhite ? garmentColor || DARK_GROUND : WHITE_GROUND;
}

/*
 * How much of a logo's ink is white (it would vanish into a white ground) and
 * how much is light at all, each as a share of the ink.
 *
 * Weighted by opacity and measured at a size that keeps fine line work: a
 * small thumbnail thins hairline strokes to under half opacity, and a count
 * of solid pixels then never sees them at all.
 */
async function lightInkOf(buffer) {
  const { data, info } = await sharp(buffer)
    .resize(512, 512, { fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  // A greyscale PNG decodes to grey + alpha: two channels, not four.
  const grey = info.channels < 4;
  const alphaAt = info.channels - 1;
  const whiteFrom = 255 - SAME_AS_WHITE;
  let ink = 0;
  let white = 0;
  let light = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    const opacity = data[i + alphaAt] / 255;
    if (opacity < 0.05) continue;
    ink += opacity;
    const r = data[i];
    const g = grey ? r : data[i + 1];
    const b = grey ? r : data[i + 2];
    if (r >= whiteFrom && g >= whiteFrom && b >= whiteFrom) white += opacity;
    if (0.299 * r + 0.587 * g + 0.114 * b > 200) light += opacity;
  }
  return ink > 0 ? { white: white / ink, light: light / ink } : { white: 0, light: 0 };
}

/*
 * The garment's own colour, sampled from the blank photo.
 *
 * It is the right ground for artwork carrying white ink: the strokes stay
 * visible the way they will once printed, and if the model draws the flattened
 * rectangle at all it is the same colour as the cloth and disappears. A neutral
 * grey does neither - it was rendered as a visible grey patch on the sleeve.
 */
async function garmentColorOf(baseBuffer) {
  try {
    const { data, info } = await sharp(baseBuffer)
      .resize(120, 120, { fit: "inside" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      // Skip the studio sweep; what remains is the garment.
      if (data[i] > 232 && data[i + 1] > 232 && data[i + 2] > 232) continue;
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
      n++;
    }
    if (!n) return null;
    const hex = (v) => Math.round(v / n).toString(16).padStart(2, "0");
    return "#" + hex(r) + hex(g) + hex(b);
  } catch {
    return null;
  }
}

/**
 * Produce ONE face image for a product.
 *
 * `decorations` are the marks for THIS face: { logo, label, tier }.
 * A face that is not the source face needs its own blank — back artwork
 * composited onto a front photo would print across the chest — so
 * `getBackBlank` supplies it.
 *
 * Returns { buffer, path }. `path` is "render" when the model produced the
 * image and "render-failed" when it did not and the blank is shipping
 * instead, so the caller can tell a real product photo from a bare garment.
 */
async function renderFaceImage({
  baseBuffer,
  sourceFace = "front",
  face = "front",
  decorations,
  method = "",
  productType = "garment",
  getBackBlank,
  onLog,
  // Optional output size / quality for the edit call. Omitted = the model's
  // default (1024x1024, high). The Department Onboarding Agent asks for
  // 2000x2000 (spec §5) on models that accept custom sizes.
  size,
  quality,
  // When true, an edit failure is thrown instead of silently shipping the
  // blank, so a caller that wants to retry at another size can.
  throwOnFailure = false
}) {
  const log = (message) => onLog && onLog(message);
  const base = face === sourceFace ? baseBuffer : await getBackBlank();

  // Sampled once: artwork carrying white ink is flattened onto the cloth's own
  // colour so those strokes survive.
  const garmentColor = await garmentColorOf(base);

  // One image per distinct artwork file; two spots sharing a logo reference
  // the same image rather than sending it twice.
  const images = [{ buffer: base, mimeType: "image/png", name: "garment.png" }];
  const indexByName = new Map();
  for (const decoration of decorations) {
    const name = decoration.logo.originalName || "logo.png";
    if (indexByName.has(name)) continue;
    indexByName.set(name, images.length + 1);
    const artwork = await prepareArtwork(decoration.logo.buffer, garmentColor);
    images.push({
      buffer: artwork,
      // Preparation re-encodes as PNG, so the declared type has to follow it.
      mimeType: artwork === decoration.logo.buffer ? decoration.logo.mimetype || "image/png" : "image/png",
      name
    });
  }

  /* One finish for the face as a rule. A face that carries both — an
     embroidered chest crest beside a printed sleeve — names the finish on
     each mark instead, and the closing sentence covers both. A face of one
     finish keeps the sentence exactly as it was A/B tested. */
  const finishes = [...new Set(decorations.map((d) => String(d.method || "")).filter(Boolean))];
  const mixedFace = /^mixed$/i.test(method) || finishes.length > 1;
  const finishOf = (decoration) => (mixedFace ? decoration.method || method : method);

  const instructions = decorations
    .map((decoration) => {
      const index = indexByName.get(decoration.logo.originalName || "logo.png");
      /* "as a badge" earned its place on chest crests - it puts the mark where
         a decorator would. But it is a literal instruction: on a screen-printed
         sleeve the model drew an actual badge, a bounded rectangle with a
         border, where the ink should sit straight on the cloth. So the word
         follows the decoration method: a patch and embroidery ARE badges, a
         print and a transfer are not. */
      const asBadge = /embroider|patch/i.test(finishOf(decoration)) ? " as a badge," : "";
      const position = positionPhrase(decoration.label);
      return (
        "Put the logo in image " + index + " on the " + String(decoration.label || "front left chest").toLowerCase() +
        (position ? ", " + position + "," : "") +
        asBadge + " " + tierPhrase(decoration.tier, decoration.label) +
        (mixedFace ? ", " + finishPhrase(finishOf(decoration)) : "") + "."
      );
    })
    .join(" ");
  const finishClause = mixedFace
    ? " Make each one look really " + [...new Set(decorations.map((d) => finishPhrase(finishOf(d))))].join(" or ") + " on the fabric, as said for it,"
    : " Make each one look really " + finishPhrase(method) + " on the fabric,";

  /* Wording matters more than any other lever here, and this sentence is the
     result of an A/B across six phrasings on the same garment.

     "as a badge" is what put the mark where a decorator would actually put it.
     But asking the model to follow "the fabric's folds and the photo's
     lighting" dulled the artwork - it shaded the ink into the cloth until the
     colours went muddy and small text stopped reading. Asking instead for the
     logo's own colours to stay bright and true keeps the crispness of the
     barest prompt while keeping the better placement. Every extra clause
     beyond this made the result worse, not better. */
  /* A sleeve print is barely visible on a flat front-facing photo: the sleeve
     is edge-on, so the artwork is squeezed into a sliver and reads as the
     wrong size no matter how it is described. Real sleeve decoration is
     photographed from the SIDE, with the decorated arm toward the camera.

     Only when every mark on this face is on a sleeve. A garment that also
     carries a chest crest or a back graphic has to stay front-on, or the
     turn hides the decoration the customer actually ordered. */
  const labels = decorations.map((decoration) => String(decoration.label || ""));
  const sleeveOnly = labels.length > 0 && labels.every((label) => /sleeve/i.test(label));
  const viewClause = sleeveOnly
    ? " Photograph the garment from the side, turned so the decorated sleeve faces the camera and the print on it is fully visible."
    : "";

  const prompt =
    "Image 1 is a " + productType + ", shown from the " + face + ". " + instructions +
    viewClause +
    finishClause +
    " keeping the logo's own colours bright, crisp and exactly as they are in its own image —" +
    " same colours, same text, spelled the same." +
    " Change nothing else about the photo.";

  try {
    const editOptions = { images, prompt };
    if (size) editOptions.size = size;
    if (quality) editOptions.quality = quality;
    editOptions.onLog = log;
    const buffer = await editImage(editOptions);
    return { buffer, path: "render" };
  } catch (error) {
    if (throwOnFailure) throw error;
    // A build that ships a blank is recoverable; a build that throws loses the
    // whole product, so the failure is logged and the garment goes through.
    log(face + " render failed (" + error.message + "); shipping the blank garment");
    return { buffer: base, path: "render-failed" };
  }
}

/**
 * A back view of the SAME garment, made from its front photo.
 *
 * Generating a back from a text prompt invents a different garment: on the
 * NL3600 test the front was a real Midnight Navy Next Level photo and the
 * generated back was a brighter navy tee with another collar, so the two
 * product images did not look like one shirt. Editing the front photo keeps
 * the colour, fabric, trims and framing, and only turns the garment around.
 */
async function deriveBackBlank({ frontBuffer, productType = "garment", color = "", onLog }) {
  const prompt =
    "Image 1 is a studio product photo of a " + productType + (color ? " in " + color : "") + ", seen from the front. " +
    "Show this exact same " + productType + " from the back instead, as the matching back-view product photo. " +
    "Keep everything identical: the same colours on every part (body, panels, mesh, brim, trims, stitching), " +
    "the same fabric, the same proportions, the same lighting, the same plain white background, " +
    "and the same size and position in the frame. " +
    "The back is plain and undecorated: no logo, no text, no tags, no labels, no graphics." +
    /* A cap's back is never seen in its front photo, and the model filled it
       with a solid twill panel on a Richardson 112, whose back is all mesh. */
    (/\b(hat|cap|snapback|trucker)\b/i.test(productType)
      ? " For a cap, the rear panels are the same material as the side panels in image 1 — if the sides are mesh, the whole back is mesh — with the adjustable closure strap at the bottom."
      : "");
  return editImage({ images: [{ buffer: frontBuffer, mimeType: "image/png", name: "front.png" }], prompt, quality: "high", onLog });
}

module.exports = { renderFaceImage, deriveBackBlank };
