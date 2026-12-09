const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const multer = require("multer");

const agent = require("../onboardingAgent");
const store = require("../onboardingStore");
const referenceTables = require("../referenceTables");
const rules = require("../onboardingRules");
const realPolicy = require("../onboardingPolicy");
const realHelium = require("../helium");
const createOnboardingRouter = require("../onboardingRoutes");
const shopifyOnboarding = require("../shopifyOnboarding");
const menuGuard = require("../megaMenuGuard");

/*
 * No blob storage, no Shopify, no Drive, no keys: the record store runs on
 * onboardingStore's in-memory adapter, the reference tables fall back to their
 * seeds (platformBlob is unconfigured), and every other collaborator is a fake
 * injected with setDeps(). Anything that tried to reach the network would
 * throw before it got there.
 */
delete process.env.AZURE_STORAGE_CONNECTION_STRING;
delete process.env.OPENAI_API_KEY;
delete process.env.AZURE_OPENAI_ENDPOINT;
delete process.env.LOCKSMITH_ACCESS_TOKEN; // §7 falls back to the checklist
process.env.GDRIVE_PARENT_FOLDER_ID = "parent-departments";
process.env.GDRIVE_OMNI_PRINTER_FOLDER_ID = "parent-omni";
process.env.SHOPIFY_STOREFRONT_DOMAIN = "fnsimple.com";
// The supplier link book runs in memory: a blank photo added to a row is
// booked there for every other department.
const linkBook = require("../linkBook");
linkBook.setBookAdapter(linkBook.memoryBookAdapter());
const sharp = require("sharp");

const DEPARTMENT = "Vacaville Fire Department";
const COLLECTION_TITLE = "1. Vacaville Fire Department";
const COLLECTION_GID = "gid://shopify/Collection/111";
const PRODUCT_GID = "gid://shopify/Product/999";

/* ---------------------------------------------------------------------------
   Fakes
   ------------------------------------------------------------------------- */

function fakeDrive({ productionFiles = [] } = {}) {
  const calls = { uploads: [], docs: [], images: [], downloads: [] };
  const folders = new Map();
  const drive = {
    calls,
    folders,
    async ensureSubfolder(name, parentId) {
      const id = `folder-${name}`;
      folders.set(id, { id, name, parentId });
      return { id, name, webViewLink: `https://drive.test/${id}` };
    },
    async listFilesInFolder(folderId) {
      if (folderId === `folder-${rules.productionFolderName(DEPARTMENT, "VAC")}`) {
        return productionFiles.map((name, i) => ({ id: `print-${i}`, name, mimeType: "image/png", modifiedTime: "2026-09-20T00:00:00.000Z" }));
      }
      return [];
    },
    async uploadBuffer(file, folderId) {
      calls.uploads.push({ name: file.originalname, folderId });
      return { id: `file-${calls.uploads.length}`, name: file.originalname, webViewLink: `https://drive.test/file-${calls.uploads.length}` };
    },
    async uploadHtmlDocument(name, html, folderId) {
      calls.docs.push({ name, folderId, html });
      return { id: `doc-${calls.docs.length}`, name, webViewLink: `https://drive.test/doc-${calls.docs.length}` };
    },
    async uploadGeneratedImage(name, buffer, folderId) {
      calls.images.push({ name, folderId, bytes: buffer.length });
      return { id: `img-${calls.images.length}`, name, webViewLink: `https://drive.test/img-${calls.images.length}` };
    },
    async downloadFileBuffer(fileId) {
      calls.downloads.push(fileId);
      const index = Number(String(fileId).replace("print-", ""));
      const name = productionFiles[index] || "unknown.png";
      return { id: fileId, name, mimeType: "image/png", size: 4, buffer: Buffer.from(`art:${name}`) };
    },
    async exportFileText() {
      return "";
    }
  };
  return drive;
}

function fakePolicy(overrides = {}) {
  return {
    ...realPolicy,
    async describeArtwork(file) {
      return `a description of ${file.originalname}`;
    },
    async extractPacketText(file) {
      return `text of ${file.originalname}`;
    },
    async reviewPolicy() {
      return {
        confirmed: [{ topic: "Colors", detail: "Navy and Midnight Navy.", source: "policy" }],
        missing: [{ topic: "Logo size", detail: "The policy never gives a logo size." }],
        questions: ["How big should the chest logo be?"],
        emailDraft: { subject: `${DEPARTMENT} store — a few questions`, body: "Hi there," },
        suggestedProducts: []
      };
    },
    async descriptionDataFor() {
      return { bullets: ["100% combed ring-spun cotton"], measurements: null, measurementsHtml: "", note: "", source: "source-product" };
    },
    ...overrides
  };
}

function fakeHelium({ present = false } = {}) {
  return {
    ...realHelium,
    async checkAllForms(tag) {
      return realHelium.EXPECTED_FORM_LABELS.map((label, i) => ({
        id: `form${i}`,
        label,
        public: true,
        present,
        exactCase: present,
        index: 3,
        insertAfter: "Suisun City Fire Department",
        insertBefore: "Vallejo Fire Department",
        total: 12,
        similar: [],
        checkedAt: new Date().toISOString(),
        tag
      }));
    }
  };
}

// The neighbours the fake proposal names, and three more department stores.
const FAKE_MENU_STORES = ["Bishop Fire Department", "Ripon Fire District", "Pine Hollow Fire Department", "Suisun City Fire Department", "FN Simple Merch"];

function fakeMenu(extraTitles = []) {
  const item = (title, i) => ({ id: `gid://shopify/MenuItem/${700 + i}`, title, type: "COLLECTION", url: `/collections/${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, resourceId: `gid://shopify/Collection/${700 + i}`, tags: [], items: [] });
  return {
    id: "gid://shopify/Menu/1",
    handle: "megamenu",
    title: "Mega Menu",
    items: [
      { id: "gid://shopify/MenuItem/1", title: "Home", type: "FRONTPAGE", url: "/", resourceId: null, tags: [], items: [] },
      { id: "gid://shopify/MenuItem/9", title: "Store", type: "COLLECTIONS", url: "/collections", resourceId: null, tags: [], items: [...FAKE_MENU_STORES, ...extraTitles].map(item) }
    ]
  };
}

/* The Shopify layer: records every call so the tests can assert on the exact
   input productSet / attachMockups received. */
/* megaMenuAvailable defaults to true: the app's token carries
   write_online_store_navigation, so a suite that defaults to "no scope" tests
   a store we do not run. menuTitles is the live menu — verifyMegaMenu answers
   from it, so an item nobody inserted cannot be "verified". */
function fakeShopify({ megaMenuAvailable = true, order = [], liveProducts = 0, menuTitles = [], realMenu = false, storeProducts = null } = {}) {
  const liveMenuTitles = [...menuTitles];
  const calls = { setProduct: [], attachMockups: [], duplicate: [], collection: [], addOption: [], addVariants: [], linkImages: [] };
  let lastSet = null;
  // What "Update product" has added to the live product since it was set.
  let addedOption = null;
  const addedVariants = [];
  const shopify = {
    calls,
    // Prices Dan set after the build, by size ({ S: "20.00" }); 0.00 otherwise.
    prices: {},
    async productVariantDetail() {
      const snapshot = await shopify.productSnapshot();
      return snapshot.variants.map((v) => ({ ...v, compareAtPrice: null, taxable: true, tracked: false, requiresShipping: true, weight: null, mediaId: v.image ? `media-${v.sku}` : "" }));
    },
    async addProductOption(id, option) {
      calls.addOption.push({ id, option });
      addedOption = option;
      return [];
    },
    async addProductVariants(id, variants) {
      calls.addVariants.push({ id, variants });
      const made = variants.map((variant) => ({
        id: `gid://shopify/ProductVariant/added-${addedVariants.length + variants.indexOf(variant) + 1}`,
        sku: variant.sku,
        title: variant.sku,
        price: variant.price,
        selectedOptions: variant.optionValues.map((ov) => ({ name: ov.optionName, value: ov.name }))
      }));
      addedVariants.push(...made);
      return made;
    },
    async linkVariantImages(id, links) {
      calls.linkImages.push({ id, links });
      return links.length;
    },
    collectionAdminUrl: (id) => `https://admin.test/collections/${id}`,
    // What a collection holds, as the Departments page's adopt and delete read it.
    async storeProducts() {
      return storeProducts || { title: COLLECTION_TITLE, id: "111", gid: COLLECTION_GID, handle: "1-vacaville-fire-department", products: [] };
    },
    async allProductTags() {
      return ["VAC", "BSH", "Embroidered", "Uniform"];
    },
    async ensureDepartmentCollection(input) {
      order.push("collection");
      calls.collection.push(input);
      return {
        id: "111",
        gid: COLLECTION_GID,
        title: input.title,
        handle: "1-vacaville-fire-department",
        descriptionHtml: input.descriptionHtml,
        image: input.bannerBuffer ? { url: "https://cdn.test/banner.png", width: 3584, height: 2048 } : null,
        created: true,
        warnings: []
      };
    },
    async findSourceProduct(styleNumber) {
      return { id: "gid://shopify/Product/1", legacyId: "1", title: `Next Level Cotton Tee (${styleNumber})`, kind: "master", url: "https://admin.test/products/1", tags: ["Master Reference"] };
    },
    async readProductForDuplication() {
      return {
        id: "gid://shopify/Product/1",
        legacyId: "1",
        title: "Next Level Cotton Tee (NL3600)",
        descriptionHtml: "<p>Next Level (NL3600)</p><ul><li>100% cotton</li></ul>",
        productType: "Tees & Tanks",
        vendor: "Next Level",
        tags: ["Master Reference"],
        options: [],
        variantDefaults: { taxable: true, requiresShipping: true, tracked: false, weight: null },
        descriptionParts: { bullets: ["100% cotton"], measurementsHtml: "", brandLine: "Next Level (NL3600)" },
        mediaCount: 2
      };
    },
    async duplicateProduct(sourceId, title) {
      calls.duplicate.push({ sourceId, title });
      return { id: PRODUCT_GID, legacyId: "999", title };
    },
    async setProduct(input) {
      order.push("product");
      calls.setProduct.push(input);
      lastSet = input;
      return {
        id: PRODUCT_GID,
        legacyId: "999",
        url: "https://admin.test/products/999",
        title: input.title,
        variants: input.variants.map((variant, i) => ({
          id: `gid://shopify/ProductVariant/${i + 1}`,
          sku: variant.sku,
          title: variant.sku,
          selectedOptions: variant.optionValues.map((ov) => ({ name: ov.optionName, value: ov.name }))
        })),
        removedCollections: [],
        warnings: [],
        collectionsFallback: false
      };
    },
    async attachMockups(id, images) {
      calls.attachMockups.push({ id, images });
      return images.map((_, i) => `gid://shopify/MediaImage/${i + 1}`);
    },
    async collectionSnapshot() {
      return {
        id: "111",
        gid: COLLECTION_GID,
        title: COLLECTION_TITLE,
        handle: "1-vacaville-fire-department",
        descriptionHtml: rules.collectionDescriptionHtml(),
        image: { url: "https://cdn.test/banner.png", width: 3584, height: 2048 },
        productsCount: 1,
        /* §9.2 keeps real products Draft, and a Draft product renders nowhere —
           so the from-outside lock proof is only possible after launch. Tests
           that exercise that proof pass liveProducts to say the store is live. */
        products: Array.from({ length: liveProducts }, (_, i) => ({ id: String(i + 1), gid: PRODUCT_GID, title: "Live product", status: "ACTIVE", tags: [], vendor: "", variantCount: 1 }))
      };
    },
    async productSnapshot() {
      if (!lastSet) return null;
      const sizeOf = (options) => options.find((o) => o.name === rules.OPTION_SIZE)?.value;
      // An option added later gives every variant already there its first value.
      const withAdded = (options) => (addedOption && !options.some((o) => o.name === addedOption.name) ? [...options, { name: addedOption.name, value: addedOption.values[0] }] : options);
      const variants = [
        ...lastSet.variants.map((variant, i) => {
          const selectedOptions = withAdded(variant.optionValues.map((ov) => ({ name: ov.optionName, value: ov.name })));
          return {
            id: `gid://shopify/ProductVariant/${i + 1}`,
            sku: variant.sku,
            price: shopify.prices[sizeOf(selectedOptions)] || "0.00",
            inventoryPolicy: "CONTINUE",
            selectedOptions,
            image: { url: `https://cdn.test/${variant.sku}.png` }
          };
        }),
        ...addedVariants.map((variant) => ({ id: variant.id, sku: variant.sku, price: variant.price, inventoryPolicy: "CONTINUE", selectedOptions: variant.selectedOptions, image: null }))
      ];
      const names = [...lastSet.options.map((o) => o.name), ...(addedOption && !lastSet.options.some((o) => o.name === addedOption.name) ? [addedOption.name] : [])];
      return {
        id: "999",
        gid: PRODUCT_GID,
        title: lastSet.title,
        status: "DRAFT",
        vendor: lastSet.vendor,
        tags: lastSet.tags,
        productType: lastSet.productType,
        options: names.map((name) => ({ name, values: [...new Set(variants.map((v) => v.selectedOptions.find((o) => o.name === name)?.value).filter(Boolean))] })),
        variants,
        media: lastSet.variants.map((variant, i) => ({ id: `m${i}`, url: `https://cdn.test/${variant.sku}.png` })),
        collections: [{ id: "111", gid: COLLECTION_GID, title: COLLECTION_TITLE }]
      };
    },
    /* A Store list with stores in it, plus whatever the live menu has gained.
       This used to answer a menu with no items at all — which megaMenuGuard
       now (rightly) refuses to write to, exactly as it refused the wiped menu
       of 13 Oct 2026. */
    async readMegaMenu() {
      if (!megaMenuAvailable) return { available: false, accessDenied: true, reason: "Access denied to menus." };
      return { available: true, menu: fakeMenu(liveMenuTitles) };
    },
    // Echoes the title it is asked for, so a caller that asks for the wrong
    // one (the collection's "N." ordinal) shows up in the live menu below.
    proposeMegaMenuInsert(menu, { title } = {}) {
      return { newItem: { title, type: "COLLECTION", url: "/collections/1-vacaville-fire-department" }, index: 3, insertAfter: "Suisun City Fire Department", insertBefore: "FN Simple Merch", alreadyPresent: false, storeItemId: "gid://shopify/MenuItem/9" };
    },
    async applyMegaMenuInsert(menu, proposal) {
      if (!megaMenuAvailable) throw new Error("Mega Menu is not writable: Access denied to menus.");
      liveMenuTitles.push(proposal.newItem.title);
      return { applied: true, alreadyPresent: false, menuItemId: "gid://shopify/MenuItem/50", index: 3 };
    },
    async verifyMegaMenu(title) {
      if (!megaMenuAvailable) return { available: false, present: false, index: -1, before: null, after: null, reason: "Access denied to menus.", accessDenied: true };
      const index = liveMenuTitles.indexOf(title);
      return { available: true, present: index !== -1, index, before: index > 0 ? liveMenuTitles[index - 1] : "Suisun City Fire Department", after: index === -1 ? null : "FN Simple Merch" };
    },
    // A change made by hand in Shopify admin, which the API never saw.
    addMenuTitleByHand: (title) => liveMenuTitles.push(title),
    liveMenuTitles: () => [...liveMenuTitles],
    lastSetProduct: () => lastSet
  };
  if (realMenu) wireRealMegaMenu(shopify);
  return shopify;
}

/*
 * The four menu functions above are stubs, so no test in this file has ever
 * put the agent's finish path through the REAL insert — the staleness check
 * included, which is the whole of what stands between "approved" and a write
 * to a shared setting. `realMenu: true` swaps in shopifyOnboarding's own
 * implementations over a verbatim dump of the live 108-entry Mega Menu.
 *
 * Call resetRealMegaMenu() after such a test: setGraphql is module state.
 */
const LIVE_MENU = require("./fixtures/megamenu-live.json");

function resetRealMegaMenu() {
  shopifyOnboarding.setGraphql(null);
}

function wireRealMegaMenu(shopify) {
  let current = JSON.parse(JSON.stringify(LIVE_MENU));
  /* These tests onboard "Vacaville Fire Department", which is a real store and
     is already in the live menu — leave it in and every insert is a no-op. */
  const storeItem = current.items.find((i) => i.type === "COLLECTIONS");
  storeItem.items = storeItem.items.filter((i) => i.title !== DEPARTMENT);

  let nextId = 970000;
  const rebuild = (items) =>
    (items || []).map((item) => ({
      id: item.id || `gid://shopify/MenuItem/${nextId++}`,
      title: item.title,
      type: item.type,
      url: item.url ?? null,
      resourceId: item.resourceId ?? null,
      tags: item.tags || [],
      items: rebuild(item.items)
    }));

  let writes = 0;
  shopifyOnboarding.setGraphql(async (query, variables = {}) => {
    if (/query megaMenu/.test(query)) return { menus: { nodes: [current] } };
    if (/mutation menuUpdate/.test(query)) {
      writes += 1;
      current = { ...current, items: rebuild(variables.items) };
      return { menuUpdate: { menu: current, userErrors: [] } };
    }
    // Every collection the menu links to still exists.
    if (/query menuResources/.test(query)) return { nodes: variables.ids.map((id) => ({ id })) };
    throw new Error(`the live-menu stub has no handler for: ${String(query).slice(0, 40)}`);
  });

  shopify.readMegaMenu = (...args) => shopifyOnboarding.readMegaMenu(...args);
  shopify.proposeMegaMenuInsert = (...args) => shopifyOnboarding.proposeMegaMenuInsert(...args);
  shopify.applyMegaMenuInsert = (...args) => shopifyOnboarding.applyMegaMenuInsert(...args);
  shopify.verifyMegaMenu = (...args) => shopifyOnboarding.verifyMegaMenu(...args);
  shopify.removeMegaMenuItemsFor = (...args) => shopifyOnboarding.removeMegaMenuItemsFor(...args);
  shopify.restoreMegaMenuItems = (...args) => shopifyOnboarding.restoreMegaMenuItems(...args);
  shopify.storeItemTitles = () => (current.items.find((i) => i.type === "COLLECTIONS").items || []).map((i) => i.title);
  // A change made outside the agent — Shopify admin, Sidekick, another app.
  shopify.changeMenuOutsideTheAgent = (change) => {
    current = change(JSON.parse(JSON.stringify(current)));
  };
  shopify.menuWrites = () => writes;
}

// What the 13 Oct 2026 rewrite left: the top level, with a new "Get Scanned"
// link, and nothing below it.
function wipeMenu(menu) {
  const items = menu.items.map((item) => ({ ...item, items: [] }));
  items.splice(2, 0, { id: "gid://shopify/MenuItem/990001", title: "Get Scanned", type: "HTTP", url: "https://scan.example/fn", resourceId: null, tags: [], items: [] });
  return { ...menu, items };
}

function fakeMockups({ base = "photo" } = {}) {
  return {
    async renderProductMockups({ product, departmentCode }) {
      const out = [];
      const styles = (product.styles || []).filter((s) => s.name).map((s) => s.name);
      const styleList = styles.length ? styles : [null];
      for (const color of product.colors || []) {
        for (const style of styleList) {
          for (const face of ["front", "back"]) {
            out.push({
              color: color.name,
              colorCode: color.code,
              style,
              face,
              buffer: Buffer.from(`${color.code}-${style || ""}-${face}`),
              fileName: rules.mockupFileName({ departmentCode, styleNumber: product.styleNumber, colorCode: color.code, style, face }),
              path: "render",
              base,
              warnings: [],
              verified: { ok: true, notes: "artwork visible" }
            });
          }
        }
      }
      return out;
    },
    async renderBanner() {
      return { buffer: Buffer.from("banner"), background: "#ffffff", logo: { width: 1600, height: 1200 } };
    }
  };
}

function fakeCatalog({ descriptionHtml = () => "" } = {}) {
  return {
    async productExists() {
      return true;
    },
    async getProduct() {
      return { id: "999", gid: PRODUCT_GID, title: "tee", descriptionHtml: descriptionHtml(), status: "DRAFT", tags: [], vendor: "" };
    }
  };
}

/* ---------------------------------------------------------------------------
   Harness
   ------------------------------------------------------------------------- */

const PRODUCTION_FILES = ["VAC-F01.png", "VAC-B01.png", "VAC-F02.png"];

/*
 * The real Locksmith module, minus the network: unconfigured (so the build
 * takes the §7 checklist path) and with a canned verdict for the storefront
 * check that final check now makes. Pass `lockAccess` to change the verdict.
 */
function fakeLocksmith(access = {}) {
  const real = require("../locksmith");
  return {
    ...real,
    configured: () => false,
    async checkPublicAccess() {
      return {
        checked: true,
        collectionUrl: "https://fnsimple.com/collections/1-vacaville-fire-department",
        publicProductLinks: 0,
        closedToPublic: true,
        opensWithSecretLink: true,
        reason: "",
        ...access
      };
    }
  };
}

function harness(options = {}) {
  store.setBlobAdapter(store.memoryBlobAdapter());
  // A fresh last-good copy per test: one test's 108-store menu must not be
  // the baseline another test's five-store menu is judged against.
  menuGuard.setStorage(menuGuard.memoryStorage());
  referenceTables.invalidate();
  const order = [];
  const shopify = options.shopify || fakeShopify({ order, liveProducts: options.liveProducts || 0, ...(options.shopifyOptions || {}) });
  const drive = options.drive || fakeDrive({ productionFiles: options.productionFiles || PRODUCTION_FILES });
  const deps = {
    shopify,
    drive,
    order,
    policy: options.policy || fakePolicy(),
    helium: options.helium || fakeHelium({ present: false }),
    mockups: options.mockups || fakeMockups(),
    locksmith: options.locksmith || fakeLocksmith(options.lockAccess),
    catalog: options.catalog || fakeCatalog({ descriptionHtml: () => shopify.lastSetProduct()?.descriptionHtml || "" }),
    shopifyCore: { shopifyConnected: () => true },
    auth: { googleConnected: () => true }
  };
  agent.setDeps({
    shopify: deps.shopify,
    drive: deps.drive,
    policy: deps.policy,
    helium: deps.helium,
    mockups: deps.mockups,
    locksmith: deps.locksmith,
    catalog: deps.catalog,
    shopifyCore: deps.shopifyCore,
    auth: deps.auth
  });
  return deps;
}

function packetFile(fieldname, originalname, mimetype = "application/pdf") {
  return { fieldname, originalname, mimetype, buffer: Buffer.from(`bytes of ${originalname}`), size: 12 };
}

const TEE_ROW = {
  id: "p1",
  brand: "Next Level",
  styleNumber: "NL3600",
  type: "T-shirt",
  title: "Next Level Cotton Tee",
  colors: ["Navy", "Midnight Navy"],
  sizes: ["S", "M"],
  styles: [{ decorationCodes: "F01/B01" }, { decorationCodes: "F02/B01" }],
  fulfillment: "Non Stock Item",
  classB: false
};

async function seedVacavilleOnList() {
  await referenceTables.upsertRows("department-codes", [{ code: "VAC", agency: "Vacaville Fire Department", city: "Vacaville", state: "CA" }], { source: "test" });
}

test.afterEach(() => {
  agent.setDeps(null);
  menuGuard.setStorage(null);
  referenceTables.invalidate();
});

/* ---------------------------------------------------------------------------
   Phase 1 — the packet
   ------------------------------------------------------------------------- */

test("createOnboarding stores the packet, reads the policies and roles the artwork", async () => {
  harness();
  const record = await agent.createOnboarding({
    payload: { departmentName: DEPARTMENT, state: "CA", contacts: [{ name: "Chief Ramos", email: "ramos@example.gov" }], notes: "Union store later." },
    files: {
      policies: [packetFile("policies", "uniform-policy.pdf")],
      artwork: [packetFile("artwork", "VFD-scramble.png", "image/png"), packetFile("artwork", "vfd-chest-f01.png", "image/png"), packetFile("artwork", "vfd-back.png", "image/png")]
    },
    by: "dan"
  });

  assert.equal(record.department.name, DEPARTMENT);
  assert.equal(record.department.tag, DEPARTMENT);
  assert.equal(record.status, "packet");
  assert.equal(record.packet.files.length, 4);

  const policyFile = record.packet.files.find((f) => f.kind === "policy");
  assert.equal(policyFile.text, "text of uniform-policy.pdf");
  assert.deepEqual(
    record.packet.files.filter((f) => f.kind === "artwork").map((f) => f.role),
    ["scramble", "chest", "back"]
  );
  assert.match(record.packet.files.find((f) => f.name === "VFD-scramble.png").description, /VFD-scramble\.png/);
  const asset = await store.getAsset(record.id, policyFile.assetId);
  assert.equal(asset.buffer.toString(), "bytes of uniform-policy.pdf");
});

test("defaultArtworkRole follows the §6.3 order (scramble beats chest beats back)", () => {
  assert.equal(agent.defaultArtworkRole("VFD scramble back.png"), "scramble");
  assert.equal(agent.defaultArtworkRole("VAC-F01.png"), "chest");
  assert.equal(agent.defaultArtworkRole("vac-back-logo.png"), "back");
  assert.equal(agent.defaultArtworkRole("random.pdf"), "");
  // Dan names artwork by its code: REA-B04 is the back, REA-F03 the chest.
  assert.equal(agent.defaultArtworkRole("REA-B04 agent.png"), "back");
  assert.equal(agent.defaultArtworkRole("REA-F03 agent.png"), "chest");
  assert.equal(agent.defaultArtworkRole("REA-LS02 agent.png"), "");
  assert.equal(agent.hasDecorationCode("REA-B04 agent.png", "B04"), true);
  assert.equal(agent.hasDecorationCode("REA-B04 agent.png", "B01"), false);
  assert.equal(agent.hasDecorationCode("REA-B040.png", "B04"), false);
});

/* ---------------------------------------------------------------------------
   Phase 2 — the department code
   ------------------------------------------------------------------------- */

test("runSetup auto-approves a department already on the list and continues into setup", async () => {
  const deps = harness();
  await seedVacavilleOnList();
  const created = await agent.createOnboarding({ payload: { departmentName: DEPARTMENT, state: "CA" }, files: [packetFile("policies", "policy.pdf")] });

  const record = await agent.runSetup(created.id, { by: "dan" });

  assert.equal(record.department.code.value, "VAC");
  assert.equal(record.department.code.source, "list");
  assert.equal(record.department.code.approved, true);
  assert.equal(record.approvals.filter((a) => a.kind === "code").length, 1);

  // §3 both folders, with the Product Images subfolder
  assert.equal(record.drive.departmentFolderId, `folder-${rules.departmentFolderName(DEPARTMENT, "VAC")}`);
  assert.equal(record.drive.productImagesFolderId, "folder-Product Images");
  assert.equal(record.drive.productionFolderId, `folder-${rules.productionFolderName(DEPARTMENT, "VAC")}`);
  // The Omni Printer folder is created for production but never read: the
  // agent has no use for print files.
  assert.deepEqual(record.drive.productionFiles, []);

  // §3 the packet is saved in the department folder, §4 the review is written
  assert.equal(deps.drive.calls.uploads.length, 1);
  assert.deepEqual(deps.drive.calls.docs.map((d) => d.name), [`Policy Review — ${DEPARTMENT} (VAC)`, `Rep Email Draft — ${DEPARTMENT} (VAC)`]);
  assert.ok(record.policyReview.reviewedAt);
  assert.equal(record.policyReview.emailDraft.subject, `${DEPARTMENT} store — a few questions`);
  assert.equal(record.status, "inputs");
});

test("runSetup proposes codes for a department that is not on the list, and approveCode records it", async () => {
  harness();
  await seedVacavilleOnList();
  const created = await agent.createOnboarding({ payload: { departmentName: "Bahama Fire Department", state: "NC" } });

  const proposed = await agent.runSetup(created.id, { by: "dan" });
  assert.equal(proposed.department.code.approved, false);
  assert.equal(proposed.status, "setup");
  assert.equal(proposed.department.code.candidates[0].code, "BAH");
  assert.ok(proposed.department.code.candidates.some((c) => c.code === "BFD"));

  // A code another agency owns is refused outright.
  await assert.rejects(() => agent.approveCode(created.id, { code: "VAC", by: "dan" }), /already used by "Vacaville Fire Department"/);

  const approved = await agent.approveCode(created.id, { code: "BAH", by: "dan" });
  assert.equal(approved.department.code.value, "BAH");
  assert.equal(approved.department.code.approved, true);
  assert.equal(approved.department.code.source, "proposed");
  assert.deepEqual(
    approved.approvals.map((a) => [a.kind, a.subject, a.by]),
    [["code", "BAH", "dan"]]
  );
  const rows = await referenceTables.departmentCodeRows();
  assert.equal(rows.find((r) => r.code === "BAH").agency, "Bahama Fire Department");
  assert.equal(approved.drive.departmentFolderId, "folder-Bahama Fire Department (BAH)");
});

test("a same-named department in another state never inherits the code, and is told to change the name", async () => {
  harness();
  await referenceTables.upsertRows("department-codes", [{ code: "CLA", agency: "Clayton Fire Department", city: "Clayton", state: "CA" }], { source: "test" });
  const created = await agent.createOnboarding({ payload: { departmentName: "Clayton Fire Department", state: "NC" } });

  const proposed = await agent.runSetup(created.id, { by: "dan" });
  assert.equal(proposed.department.code.approved, false, "the CA agency's code is not auto-approved for NC");
  const messages = proposed.events.map((e) => e.message).join("\n");
  assert.match(messages, /is on the Department Code List but in CA/);
  assert.match(messages, /A department named "Clayton Fire Department" already exists with code CLA \(CA\).*change this onboarding's name/);

  // Same name, other state: approving the namesake's code is refused.
  await assert.rejects(() => agent.approveCode(created.id, { code: "CLA", by: "dan" }), /belongs to "Clayton Fire Department" in CA, and this department is in NC/);

  // The agent does the naming: a store name of its own and the first free code.
  const reco = proposed.department.code.recommendation;
  assert.equal(reco.name, "Clayton Fire Department NC");
  assert.equal(reco.code, "CFD");
  assert.match(reco.summary, /rename the store to "Clayton Fire Department NC" and approve CFD.*already CLA in CA/);

  // One click: rename and approve together; tag, collection and folders follow.
  const approved = await agent.approveCode(created.id, { code: reco.code, name: reco.name, by: "dan" });
  assert.equal(approved.department.name, "Clayton Fire Department NC");
  assert.equal(approved.department.tag, "Clayton Fire Department NC");
  assert.equal(approved.collection.title, "1. Clayton Fire Department NC");
  assert.equal(approved.department.code.value, "CFD");
  assert.equal(approved.drive.departmentFolderId, "folder-Clayton Fire Department NC (CFD)");
  assert.deepEqual(approved.approvals.map((a) => a.kind), ["name", "code"]);
  const rows = await referenceTables.departmentCodeRows();
  assert.equal(rows.find((r) => r.code === "CFD").agency, "Clayton Fire Department NC");

  // Once its folders exist the name is fixed.
  await assert.rejects(() => agent.approveCode(created.id, { code: "CFD", name: "Something Else FD", by: "dan" }), /cannot change after its folders/);
});

test("a list tie between a fire department and a fire protection district recommends the matching kind", async () => {
  harness();
  await referenceTables.upsertRows(
    "department-codes",
    [
      { code: "VAC", agency: "City of Vacaville FD", city: "Vacaville", state: "CA" },
      { code: "VVF", agency: "Vacaville FPD", city: "Vacaville", state: "CA" }
    ],
    { source: "test" }
  );
  const created = await agent.createOnboarding({ payload: { departmentName: "Vacaville Fire Department", state: "CA" } });
  const record = await agent.runSetup(created.id, { by: "dan" });
  assert.equal(record.department.code.approved, false, "a tie is never auto-approved");
  const reco = record.department.code.recommendation;
  assert.equal(reco.code, "VAC");
  assert.equal(reco.name, "");
  assert.match(reco.summary, /only City of Vacaville FD is one/);
});

test("a code the agent proposes from scratch comes with a one-line recommendation", async () => {
  harness();
  const created = await agent.createOnboarding({ payload: { departmentName: "Bahama Fire Department", state: "NC" } });
  const record = await agent.runSetup(created.id, { by: "dan" });
  assert.equal(record.department.code.recommendation.code, "BAH");
  assert.match(record.department.code.recommendation.summary, /approve BAH \(first three letters of the name\) — no other department uses it/);
  assert.match(record.events.map((e) => e.message).join("\n"), /Recommended for Dan: approve BAH/);
});

test("the list row in the department's own state wins a same-name tie", async () => {
  harness();
  await referenceTables.upsertRows(
    "department-codes",
    [
      { code: "RSC", agency: "Ross Fire Department", city: "Ross", state: "CA" },
      { code: "RSN", agency: "Ross Fire Department", city: "Ross", state: "NV" }
    ],
    { source: "test" }
  );
  const nv = await agent.createOnboarding({ payload: { departmentName: "Ross Fire Department", state: "NV" } });
  const record = await agent.runSetup(nv.id, { by: "dan" });
  assert.equal(record.department.code.value, "RSN");
  assert.equal(record.department.code.approved, true);
});

test("two equally good list matches in the same state wait for Dan", async () => {
  harness();
  await referenceTables.upsertRows(
    "department-codes",
    [
      { code: "MLA", agency: "Mill Fire Department", city: "North", state: "CA" },
      { code: "MLB", agency: "Mill Fire Department", city: "South", state: "CA" }
    ],
    { source: "test" }
  );
  const created = await agent.createOnboarding({ payload: { departmentName: "Mill Fire Department", state: "CA" } });
  const record = await agent.runSetup(created.id, { by: "dan" });
  assert.equal(record.department.code.approved, false);
  assert.match(record.events.map((e) => e.message).join("\n"), /More than one agency .* matches "Mill Fire Department" equally well/);
  // Both are fire departments, so the agent cannot tell them apart — it says so.
  assert.equal(record.department.code.recommendation.code, "");
  assert.match(record.department.code.recommendation.summary, /MLA \(Mill Fire Department, North\) and MLB \(Mill Fire Department, South\).*pick the one/);
});

test("approveCode refuses a code that is only in use on Shopify products", async () => {
  harness();
  const created = await agent.createOnboarding({ payload: { departmentName: "Bahama Fire Department", state: "NC" } });
  // BSH is a live product tag (fakeShopify) but on no list and in no folder.
  await assert.rejects(() => agent.approveCode(created.id, { code: "BSH", by: "dan" }), /already on Shopify products/);
});

test("approveCode refuses anything that is not a 3–4 letter code", async () => {
  harness();
  const created = await agent.createOnboarding({ payload: { departmentName: "Bahama Fire Department" } });
  await assert.rejects(() => agent.approveCode(created.id, { code: "B4" }), /3 or 4 letters/);
});

/* ---------------------------------------------------------------------------
   Phase 3 — product rows
   ------------------------------------------------------------------------- */

async function readyForProducts() {
  const deps = harness();
  await seedVacavilleOnList();
  const created = await agent.createOnboarding({
    payload: { departmentName: DEPARTMENT, state: "CA" },
    files: { artwork: [packetFile("artwork", "VFD-scramble.png", "image/png")] }
  });
  await agent.runSetup(created.id, { by: "dan" });
  return { deps, id: created.id };
}

test("saveProducts starts an empty row from how the store sells the blank (Pine Hollow run)", async () => {
  const { deps, id } = await readyForProducts();
  // The policy says "Richardson 112"; the store's blank is R112, sold as
  // "Snap Back Hat <CODE>", One Week Item.
  deps.shopify.resolveStyleNumber = async (brand, style) => (brand === "Richardson" && style === "112" ? "R112" : style);
  deps.shopify.storeProfile = async (style) =>
    style === "R112" ? { styleNumber: "R112", name: "Snap Back Hat", vendor: "One Week Item", colorCodes: ["NVY", "BLK"], sampleSize: 51 } : null;

  const record = await agent.saveProducts(
    id,
    [
      { id: "p1", brand: "Richardson", styleNumber: "112", type: "Hat", colors: ["Navy"], sizes: ["One size fits all"], decorationMethod: "embroidery", decorationCodes: "E01" },
      // What Dan typed always wins over the store's defaults.
      { id: "p2", brand: "Richardson", styleNumber: "112", type: "Hat", title: "Duty Cap", fulfillment: "Non Stock Item", colors: ["Navy"], sizes: ["OSFA"], decorationMethod: "embroidery", decorationCodes: "E02" }
    ],
    { by: "dan" }
  );
  const [hat, typed] = record.products;
  assert.equal(hat.styleNumber, "R112");
  assert.equal(hat.title, "Snap Back Hat VAC");
  assert.equal(hat.fulfillment, "One Week Item");
  assert.deepEqual(hat.storeProfile.colorCodes, ["NVY", "BLK"]);
  assert.equal(typed.title, "Duty Cap");
  assert.equal(typed.fulfillment, "Non Stock Item");
});

test("saveProducts: changing a built row's logos drops its old mockups and flags the stale product", async () => {
  const { id } = await readyForProducts();
  await agent.saveProducts(id, [{ ...TEE_ROW, styles: [] , decorationCodes: "", decorationMethod: "" }], { by: "dan" });
  // Pretend a build made a logo-less tee from that row.
  await store.updateOnboarding(id, (r) => {
    r.products[0].mockups = [{ assetId: "a1", color: "Navy", face: "front", path: "stock" }];
    r.products[0].shopify = { gid: "gid://shopify/Product/1", url: "https://admin/products/1" };
    return r;
  });
  const record = await agent.saveProducts(id, [{ ...TEE_ROW, styles: [], decorationMethod: "print", decorationCodes: "F01/B01" }], { by: "dan" });
  const tee = record.products[0];
  assert.deepEqual(tee.mockups, [], "logo-less mockups are not reused");
  assert.match(tee.validation.warnings.join(" "), /Already built in Shopify .*Delete that draft/);
  // Re-saving the same spec changes nothing.
  const again = await agent.saveProducts(id, record.products, { by: "dan" });
  assert.doesNotMatch(again.products[0].validation.warnings.join(" "), /Already built/);
});

test("saveProducts validates every row, previews the SKUs and proposes an unknown colour", async () => {
  const { id } = await readyForProducts();

  const record = await agent.saveProducts(id, [TEE_ROW, { ...TEE_ROW, id: "p2", styleNumber: "PC61", colors: ["Fire Engine Red"], styles: [{ decorationCodes: "F01" }] }], { by: "dan" });

  const tee = record.products.find((p) => p.id === "p1");
  assert.equal(tee.validation.ok, true);
  assert.deepEqual(tee.validation.errors, []);
  assert.deepEqual(tee.validation.skuPreview, [
    "NL3600-S-NVY-VAC-F01/B01",
    "NL3600-S-NVY-VAC-F02/B01",
    "NL3600-M-NVY-VAC-F01/B01",
    "NL3600-M-NVY-VAC-F02/B01",
    "NL3600-S-MN-VAC-F01/B01",
    "NL3600-S-MN-VAC-F02/B01",
    "NL3600-M-MN-VAC-F01/B01",
    "NL3600-M-MN-VAC-F02/B01"
  ]);

  const red = record.products.find((p) => p.id === "p2");
  assert.equal(red.validation.ok, false);
  assert.match(red.validation.errors.join(" "), /not on the Color Code List/);
  const pending = await referenceTables.pendingProposals("color-codes");
  assert.deepEqual(pending.map((p) => p.row.code), ["FER"]);

  // The blank is remembered for the next department (Part 4).
  const blank = await referenceTables.blankByStyleNumber("NL3600");
  assert.equal(blank.brand, "Next Level");
  assert.equal(blank.fulfillment, rules.VENDOR_NON_STOCK);
});

test("proposeColor approves the code, adds it to the list and re-validates the rows", async () => {
  const { id } = await readyForProducts();
  await agent.saveProducts(id, [{ ...TEE_ROW, id: "p2", styleNumber: "PC61", colors: ["Fire Engine Red"], styles: [{ decorationCodes: "F01" }] }], { by: "dan" });

  const record = await agent.proposeColor(id, { color: "Fire Engine Red", code: "FER", by: "dan" });

  assert.equal(record.products[0].validation.ok, true);
  assert.equal(record.products[0].validation.skuPreview[0], "PC61-S-FER-VAC-F01");
  assert.deepEqual(
    record.approvals.filter((a) => a.kind === "color").map((a) => a.subject),
    ["Fire Engine Red → FER"]
  );
  const colors = await referenceTables.colorTable();
  assert.equal(colors.find((c) => c.code === "FER").color, "Fire Engine Red");
});

test("re-saving a row keeps the blank photos already attached to it", async () => {
  const { id } = await readyForProducts();
  await agent.saveProducts(id, [TEE_ROW], { by: "dan" });
  await agent.addFiles(id, { files: [packetFile("files", "navy-front.png", "image/png")], kind: "blank", productId: "p1", color: "Navy", face: "front" });

  // The console sends the row back with its id; a fresh row without one is
  // matched on its style number.
  const withId = await agent.saveProducts(id, [{ ...TEE_ROW, sizes: ["S", "M", "L"] }], { by: "dan" });
  assert.ok(withId.products[0].blankPhotos.Navy.front);
  const { id: _dropped, ...idless } = TEE_ROW;
  const withoutId = await agent.saveProducts(id, [idless], { by: "dan" });
  assert.ok(withoutId.products[0].blankPhotos.Navy.front);
  assert.equal(withoutId.products.length, 1);
});

/* Foresthill, 2026-10-13: Dan uploaded a blank photo of the Delta FF180 and
   redid its images; SCC ordered the same hat two hours later and was drawn an
   invented one, because the photo lived only on Foresthill's row. */
test("a blank photo added to a row is kept in the link book for every other department", async () => {
  const { id } = await readyForProducts();
  await agent.saveProducts(id, [TEE_ROW], { by: "dan" });
  const png = await sharp({ create: { width: 600, height: 600, channels: 3, background: "#1f2a44" } }).png().toBuffer();
  const record = await agent.addFiles(id, {
    files: [{ fieldname: "files", originalname: "navy-front.png", mimetype: "image/png", buffer: png, size: png.length }],
    kind: "blank",
    productId: "p1",
    color: "Navy",
    face: "front",
    by: "dan"
  });
  const assetId = record.products[0].blankPhotos.Navy.front;
  assert.match(record.events.at(-1).message, /kept for every department that orders this garment and colour/);

  // Booked the way a build looks the garment up, pointing back at this upload.
  const entry = await linkBook.lookupSupplierLink("next level|nl3600|navy|t-shirt");
  assert.equal(entry.status, "verified");
  assert.equal(entry.source, "upload");
  assert.deepEqual([entry.photoFrom.onboardingId, entry.photoFrom.assetId, entry.photoFrom.department], [id, assetId, DEPARTMENT]);
  assert.ok((await linkBook.readSupplierPhoto(entry.photoBlob)).equals(png));

  // A file that is not a usable photo is still added to the row, and the event says why it is not shared.
  const tiny = await agent.addFiles(id, { files: [packetFile("files", "navy-back.png", "image/png")], kind: "blank", productId: "p1", color: "Navy", face: "back" });
  assert.ok(tiny.products[0].blankPhotos.Navy.back);
  assert.match(tiny.events.at(-1).message, /not kept for other departments: the file is not an image/);

  // Removing the upload from its row forgets it; the garment is back in the repair queue.
  await agent.removeFile(id, assetId, { by: "dan" });
  const after = await linkBook.lookupSupplierLink("next level|nl3600|navy|t-shirt");
  assert.equal(after.status, "failed");
  assert.equal(after.photoBlob, undefined);
  assert.equal(await linkBook.readSupplierPhoto(entry.photoBlob), null);
});

test("saveProducts refuses a row before the department code is approved", async () => {
  harness();
  const created = await agent.createOnboarding({ payload: { departmentName: DEPARTMENT } });
  await assert.rejects(() => agent.saveProducts(created.id, [TEE_ROW]), /Approve the department code/);
});

/* ---------------------------------------------------------------------------
   Phase 4 — the build
   ------------------------------------------------------------------------- */

async function builtOnboarding(options = {}) {
  const deps = harness(options);
  await seedVacavilleOnList();
  const created = await agent.createOnboarding({
    payload: { departmentName: DEPARTMENT, state: "CA" },
    files: { artwork: [packetFile("artwork", "VFD-scramble.png", "image/png")], policies: [packetFile("policies", "policy.pdf")] }
  });
  await agent.runSetup(created.id, { by: "dan" });
  await agent.saveProducts(created.id, [TEE_ROW], { by: "dan" });
  const result = await agent.startBuild(created.id, { by: "dan", wait: true });
  return { deps, id: created.id, result, record: await store.getOnboarding(created.id) };
}

test("the build creates the collection before any product and writes §9 exactly", async () => {
  const { deps, record } = await builtOnboarding();

  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.deepEqual(deps.order, ["collection", "product"]);
  assert.equal(record.collection.id, "111");
  assert.equal(record.collection.title, COLLECTION_TITLE);
  assert.equal(deps.shopify.calls.collection[0].descriptionHtml, rules.collectionDescriptionHtml());
  assert.ok(deps.shopify.calls.collection[0].bannerBuffer, "the banner is rendered from the scramble logo");
  assert.equal(record.collection.bannerLogoReason, "the scramble logo");

  // §9.1 duplicate the master, never edit it
  assert.deepEqual(deps.shopify.calls.duplicate, [{ sourceId: "gid://shopify/Product/1", title: "Next Level Cotton Tee" }]);
  const input = deps.shopify.calls.setProduct[0];
  assert.equal(input.productId, PRODUCT_GID);
  assert.equal(input.sourceProductId, "gid://shopify/Product/1");

  // §9.4 tags, §9.5 vendor, §9.6 options
  assert.deepEqual(input.tags, ["VAC"]);
  assert.equal(input.vendor, rules.VENDOR_NON_STOCK);
  assert.deepEqual(input.options.map((o) => o.name), [rules.OPTION_COLOR, rules.OPTION_SIZE, rules.OPTION_STYLE]);
  assert.deepEqual(input.options[2].values, ["Style 1", "Style 2"]);

  // §10 a SKU for every size × colour × style
  assert.deepEqual(input.variants.map((v) => v.sku), [
    "NL3600-S-NVY-VAC-F01/B01",
    "NL3600-S-NVY-VAC-F02/B01",
    "NL3600-M-NVY-VAC-F01/B01",
    "NL3600-M-NVY-VAC-F02/B01",
    "NL3600-S-MN-VAC-F01/B01",
    "NL3600-S-MN-VAC-F02/B01",
    "NL3600-M-MN-VAC-F01/B01",
    "NL3600-M-MN-VAC-F02/B01"
  ]);
  assert.equal(new Set(input.variants.map((v) => v.sku)).size, 8);

  // §9.2 Draft, §11 the disclaimer leads a decorated product's description
  assert.equal(record.products[0].buildState, "created");
  assert.ok(input.descriptionHtml.startsWith(rules.LOGO_DISCLAIMER_HTML));
  assert.ok(input.descriptionHtml.includes(rules.NON_STOCK_NOTICE.title));
  assert.deepEqual(input.collectionGids, [COLLECTION_GID]);
  assert.equal(record.products[0].shopify.variantCount, 8);
});

test("the build never touches the production files — not even to read them", async () => {
  const { deps } = await builtOnboarding();
  assert.equal(deps.drive.calls.downloads.length, 0);
  assert.ok(!Object.keys(deps.drive).includes("trashFile"));
});

test("front mockups bind to the variants of their own Style and Colour; backs stay in the gallery", async () => {
  const { deps, record } = await builtOnboarding();

  const { images } = deps.shopify.calls.attachMockups[0];
  assert.equal(images.length, 8, "front and back for 2 colours × 2 styles");
  // Fronts first: Shopify binds the FIRST media offered for a variant.
  assert.deepEqual(images.slice(0, 4).map((i) => i.filename.endsWith("FRONT.png")), [true, true, true, true]);

  const variants = deps.shopify.calls.setProduct[0].variants.map((variant, i) => ({
    id: `gid://shopify/ProductVariant/${i + 1}`,
    sku: variant.sku,
    options: Object.fromEntries(variant.optionValues.map((ov) => [ov.optionName, ov.name]))
  }));
  const navyStyle1 = images.find((i) => i.filename === "VAC_NL3600_NVY_Style1_FRONT.png");
  const expected = variants.filter((v) => v.options.Color === "Navy" && v.options.Style === "Style 1").map((v) => v.id);
  assert.equal(expected.length, 2);
  assert.deepEqual(navyStyle1.variantIds, expected);

  const mnStyle2 = images.find((i) => i.filename === "VAC_NL3600_MN_Style2_FRONT.png");
  assert.deepEqual(
    mnStyle2.variantIds,
    variants.filter((v) => v.options.Color === "Midnight Navy" && v.options.Style === "Style 2").map((v) => v.id)
  );
  for (const back of images.filter((i) => i.filename.endsWith("BACK.png"))) assert.deepEqual(back.variantIds, []);

  // Every mockup is kept as an asset and copied into Product Images.
  assert.equal(record.products[0].mockups.length, 8);
  assert.ok(record.products[0].mockups.every((m) => m.assetId && m.driveUrl));
  assert.equal(deps.drive.calls.images.filter((i) => i.folderId === "folder-Product Images").length, 8);
});

test("an AI-generated blank is recorded and reported, never passed off as the garment", async () => {
  const { id, record } = await builtOnboarding({ mockups: fakeMockups({ base: "generated" }) });

  // The provenance survives the hop from renderer to record. It used to be
  // computed and then dropped, which made an invention and a photograph of the
  // real garment indistinguishable everywhere downstream.
  assert.ok(record.products[0].mockups.length > 0);
  assert.ok(
    record.products[0].mockups.every((mockup) => mockup.base === "generated"),
    `bases: ${JSON.stringify(record.products[0].mockups.map((m) => m.base))}`
  );

  const checked = await agent.finalCheck(id, { by: "dan" });
  const warning = checked.report.warnings.find((w) => /AI-generated blank/.test(w));
  assert.ok(warning, `report warnings: ${JSON.stringify(checked.report.warnings)}`);
  assert.match(warning, /Upload blank photos and re-run/);
  // One line per product, not one per image.
  assert.equal(checked.report.warnings.filter((w) => /AI-generated blank/.test(w)).length, 1);
  // A warning, not missing information: generation is a deliberate fallback,
  // so saying so must not create a second gate the store can never pass.
  assert.equal(checked.report.missingInformation.some((m) => /AI-generated/.test(m)), false);
});

test("a face with no artwork names the artwork, not whichever warning came first", async () => {
  const { id } = await builtOnboarding();
  const face = await store.updateOnboarding(id, (r) => {
    const mockup = r.products[0].mockups[0];
    // Records built before the renderer carried `reason` are still in the
    // store, and this one is a hat with no embroidery proof.
    delete mockup.reason;
    mockup.path = "missing-artwork";
    mockup.warnings = [
      `${mockup.color} ${mockup.face}: no blank photo was supplied and no supplier photo was found, so this garment is AI-generated rather than a picture of the real item. Upload a ${mockup.face} photo of the blank and re-run to replace it.`,
      `No artwork for E01 (VAC-E01); the ${mockup.face} image is the blank.`
    ];
    return r;
  }).then((r) => r.products[0].mockups[0]);

  const checked = await agent.finalCheck(id, { by: "dan" });
  const line = checked.report.missingInformation.find((m) => /No artwork for E01/.test(m));
  assert.ok(line, JSON.stringify(checked.report.missingInformation));

  /* Telling Dan to upload a blank photo for a hat whose real problem is a
     missing E01 proof sends him round the loop again. */
  assert.equal(/Upload a \w+ photo of the blank/.test(line), false, line);
  const prefix = `${face.color} ${face.face}:`;
  assert.equal(line.split(prefix).length - 1, 1, `"${prefix}" should appear once: ${line}`);
});


test("a blank from a real photo raises no invented-garment warning", async () => {
  const { id, record } = await builtOnboarding();
  assert.ok(record.products[0].mockups.every((mockup) => mockup.base === "photo"));
  const checked = await agent.finalCheck(id, { by: "dan" });
  assert.equal(checked.report.warnings.some((w) => /AI-generated blank/.test(w)), false);
});

test("without Locksmith the lock becomes the §7 checklist, not a silent skip", async () => {
  const { record } = await builtOnboarding();
  assert.equal(record.lock.status, "manual");
  assert.equal(record.lock.checklist.length, 6);
  assert.match(record.lock.checklist[1], /Enable this lock, Protect products in this collection, Hide from navigation menus, Hide from lists/);
  assert.match(record.lock.checklist[3], /"Vacaville Fire Department" exactly/);
});

test("a re-run skips the product that already exists instead of creating a second one", async () => {
  const { deps, id } = await builtOnboarding();
  assert.equal(deps.shopify.calls.setProduct.length, 1);

  await agent.startBuild(id, { by: "dan", wait: true, force: true });
  const record = await store.getOnboarding(id);
  assert.equal(deps.shopify.calls.setProduct.length, 1, "the product was not created twice");
  assert.equal(record.build.steps.find((s) => s.key === "products:p1").state, "skipped");
});

/* Ripon's hat: the mockups uploaded, a deploy cut the build before they were
   bound, and the record was repaired by hand without marking the images owed.
   Every re-run then skipped it as "already created" and the final check
   failed on "no front image" forever. */
function interruptedImages(snapshot, record, { inGallery = true } = {}) {
  const product = record.products[0];
  const media = inGallery
    ? product.mockups.map((m, i) => ({
        id: `gid://shopify/MediaImage/${100 + i}`,
        url: `https://cdn.test/${m.fileName}`,
        alt: `${snapshot.title} — ${m.color}${m.style ? ` ${m.style}` : ""} ${m.face}`
      }))
    : [];
  return { ...snapshot, media, variants: snapshot.variants.map((v) => ({ ...v, image: null })) };
}

const optionOf = (variant, name) => (variant.selectedOptions || []).find((o) => o.name === name)?.value;

test("a re-run binds a front that uploaded but was never attached — no re-upload, nothing deleted", async () => {
  const { deps, id, record } = await builtOnboarding();
  const shopify = deps.shopify;
  const snapshot = await shopify.productSnapshot();
  const broken = interruptedImages(snapshot, record);
  shopify.productSnapshot = async () => broken;
  const links = [];
  shopify.linkVariantImages = async (gid, list) => {
    links.push(...list);
    return list.length;
  };
  shopify.replaceProductImages = async () => assert.fail("a repair must not delete the gallery");
  const uploadsBefore = shopify.calls.attachMockups.length;

  await agent.startBuild(id, { by: "dan", wait: true, force: true });
  const after = await store.getOnboarding(id);

  assert.equal(shopify.calls.setProduct.length, 1, "the product was not created again");
  assert.equal(shopify.calls.attachMockups.length, uploadsBefore, "nothing was uploaded again");
  assert.equal(links.length, broken.variants.length, "every bare variant is bound");
  for (const link of links) {
    const variant = broken.variants.find((v) => v.id === link.variantId);
    const media = broken.media.find((m) => m.id === link.mediaId);
    const style = optionOf(variant, rules.OPTION_STYLE);
    assert.equal(media.alt, `${snapshot.title} — ${optionOf(variant, rules.OPTION_COLOR)}${style ? ` ${style}` : ""} front`, "its own colour and style's FRONT, never a back");
  }
  const step = after.build.steps.find((s) => s.key === "products:p1");
  assert.equal(step.state, "complete");
  assert.match(step.detail, /already created; \d+ variant image\(s\) re-attached/);
  assert.equal(after.products[0].buildState, "created");
});

test("a re-run uploads a missing front only when it is not in the gallery at all", async () => {
  const { deps, id, record } = await builtOnboarding();
  const shopify = deps.shopify;
  const snapshot = await shopify.productSnapshot();
  shopify.productSnapshot = async () => interruptedImages(snapshot, record, { inGallery: false });
  shopify.linkVariantImages = async () => assert.fail("nothing in the gallery to bind");
  const uploadsBefore = shopify.calls.attachMockups.length;

  await agent.startBuild(id, { by: "dan", wait: true, force: true });

  const uploads = shopify.calls.attachMockups.slice(uploadsBefore);
  assert.equal(uploads.length, 1);
  assert.ok(uploads[0].images.length > 0);
  assert.ok(uploads[0].images.every((img) => / front$/.test(img.alt) && img.variantIds.length > 0), JSON.stringify(uploads[0].images.map((i) => i.alt)));
});

test("a re-run still skips a product whose variants all show an image", async () => {
  const { deps, id } = await builtOnboarding();
  deps.shopify.linkVariantImages = async () => assert.fail("nothing to repair");
  const uploadsBefore = deps.shopify.calls.attachMockups.length;
  await agent.startBuild(id, { by: "dan", wait: true, force: true });
  const record = await store.getOnboarding(id);
  assert.equal(deps.shopify.calls.attachMockups.length, uploadsBefore);
  assert.equal(record.build.steps.find((s) => s.key === "products:p1").state, "skipped");
});

test("a front that matches no variant's Color is reported at build time, not only by the final check", async () => {
  const shopify = fakeShopify({ order: [] });
  const realSet = shopify.setProduct.bind(shopify);
  shopify.setProduct = async (input) => {
    const out = await realSet(input);
    return {
      ...out,
      variants: out.variants.map((v) => ({
        ...v,
        selectedOptions: v.selectedOptions.map((o) => (o.name === rules.OPTION_COLOR ? { ...o, value: "Unlisted Colour" } : o))
      }))
    };
  };
  const { record } = await builtOnboarding({ shopify });
  const warnings = (record.events || []).filter((e) => e.type === "warning" && /matched no variant's Color/.test(e.message));
  // One per front (colour × style), each naming the image it is about.
  const fronts = record.products[0].mockups.filter((m) => m.face === "front");
  assert.equal(warnings.length, fronts.length, JSON.stringify((record.events || []).map((e) => e.message)));
});

test("one failing product does not sink the run", async () => {
  const shopify = fakeShopify({ order: [] });
  shopify.duplicateProduct = async () => {
    throw new Error("Shopify productDuplicate: throttled");
  };
  const { record } = await builtOnboarding({ shopify, shopifyOptions: {} });
  assert.equal(record.products[0].buildState, "failed");
  assert.match(record.products[0].buildError, /throttled/);
  assert.equal(record.build.state, "failed");
  // The collection still exists — the run went as far as it could.
  assert.equal(record.collection.id, "111");
});

test("a copy Shopify refuses to overwrite is removed, not left as a Draft under the department's title", async () => {
  const shopify = fakeShopify({ order: [] });
  const deleted = [];
  shopify.deleteProduct = async (gid) => deleted.push(gid);
  shopify.setProduct = async () => {
    throw new Error("Shopify productSet: At least one value for the option linked to the 'shopify.color-pattern' metafield is invalid");
  };
  const { record } = await builtOnboarding({ shopify, shopifyOptions: {} });
  assert.equal(record.products[0].buildState, "failed");
  assert.match(record.products[0].buildError, /color-pattern/, "the row still shows Shopify's own reason");
  assert.deepEqual(deleted, [PRODUCT_GID]);
  assert.ok(record.build.log.some((l) => /unfinished copy was removed/.test(l)));
});

/* ---------------------------------------------------------------------------
   One product at a time — the Departments page's New product
   ------------------------------------------------------------------------- */

const HAT_ROW = {
  brand: "Richardson",
  styleNumber: "R112",
  type: "Hat",
  colors: ["Navy"],
  sizes: ["OSFA"],
  decorationMethod: "embroidery",
  decorationCodes: "E01",
  fulfillment: "Non Stock Item"
};

test("saveProduct checks one row and leaves the rows already saved exactly as they were", async () => {
  const { id, record: before } = await builtOnboarding();
  const first = before.products[0];

  const { onboarding, product } = await agent.saveProduct(id, "", HAT_ROW, { by: "dan" });
  assert.equal(onboarding.products.length, 2);
  assert.deepEqual(onboarding.products[0], first, "the built row was not touched");
  assert.equal(product.id, "p2");
  assert.equal(product.validation.ok, true, (product.validation.errors || []).join("; "));
  assert.equal(product.validation.skuPreview.length, 1);
  assert.match(product.validation.skuPreview[0], /^R112-.*-VAC-E01$/);

  // Saved again by id: same slot, the first row still untouched.
  const again = await agent.saveProduct(id, product.id, { ...HAT_ROW, colors: ["Navy", "Midnight Navy"] }, { by: "dan" });
  assert.equal(again.product.id, "p2");
  assert.equal(again.onboarding.products.length, 2);
  assert.deepEqual(again.onboarding.products[0], first);
  assert.equal(again.product.validation.skuPreview.length, 2);

  await assert.rejects(() => agent.saveProduct(id, "", { brand: "", styleNumber: "" }, { by: "dan" }), /Pick a garment first/);
});

test("createProducts adds one product to a built store and leaves the collection, the lock and the other products alone", async () => {
  const { deps, id } = await builtOnboarding();
  const { product } = await agent.saveProduct(id, "", HAT_ROW, { by: "dan" });
  const collectionWrites = deps.shopify.calls.collection.length;
  const statusBefore = (await store.getOnboarding(id)).status;

  const started = await agent.createProducts(id, product.id, { by: "dan", wait: true });
  assert.equal(started.started, true);
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.deepEqual(record.build.scope, { kind: "products", productIds: ["p2"] });
  assert.deepEqual(
    record.build.steps.map((s) => s.key),
    ["preflight", "mockups:p2", "products:p2"],
    "only this product's steps ran — no collection, lock, shared settings or final check"
  );
  assert.equal(deps.shopify.calls.collection.length, collectionWrites, "the collection was not written again");
  assert.equal(deps.shopify.calls.setProduct.length, 2);
  assert.deepEqual(deps.shopify.calls.setProduct[1].collectionGids, [COLLECTION_GID], "the new product goes into the store's collection");
  assert.deepEqual(deps.shopify.calls.setProduct[1].tags, ["VAC", rules.TAG_EMBROIDERED]);
  assert.equal(record.products[1].buildState, "created");
  assert.ok(record.products[1].shopify.gid);
  assert.ok(record.products[1].mockups.length > 0, "its mockups were made");
  assert.equal(record.products[0].shopify.gid, PRODUCT_GID, "the first product is as it was");
  assert.equal(record.status, statusBefore, "a product-only run does not re-judge the store");

  // Created once: a second create for the same row is refused, and so is removing it.
  await assert.rejects(() => agent.createProducts(id, product.id, { by: "dan" }), /already in Shopify/);
  await assert.rejects(() => agent.removeProduct(id, product.id, { by: "dan" }), /already in Shopify/);
});

test("createProducts makes several rows in one run, each with its own steps, and none when one row does not validate", async () => {
  const { deps, id } = await builtOnboarding();
  const hat = (await agent.saveProduct(id, "", HAT_ROW, { by: "dan" })).product;
  const bad = (await agent.saveProduct(id, "", { ...HAT_ROW, styleNumber: "R112", colors: ["Navy"], sizes: [] }, { by: "dan" })).product;
  const made = deps.shopify.calls.setProduct.length;

  // One row that does not validate stops the whole run before anything is made.
  await assert.rejects(() => agent.createProducts(id, [hat.id, bad.id], { by: "dan" }), /has not passed validation/);
  assert.equal(deps.shopify.calls.setProduct.length, made, "nothing was created");

  const fixed = (await agent.saveProduct(id, bad.id, { ...HAT_ROW, colors: ["Black"] }, { by: "dan" })).product;
  assert.equal(fixed.validation.ok, true, (fixed.validation.errors || []).join("; "));
  const started = await agent.createProducts(id, [hat.id, fixed.id], { by: "dan", wait: true });
  assert.equal(started.started, true);
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.deepEqual(record.build.scope, { kind: "products", productIds: [hat.id, fixed.id] });
  assert.deepEqual(record.build.steps.map((s) => s.key), ["preflight", `mockups:${hat.id}`, `mockups:${fixed.id}`, `products:${hat.id}`, `products:${fixed.id}`]);
  assert.equal(deps.shopify.calls.setProduct.length, made + 2, "one Draft per row");
  for (const rowId of [hat.id, fixed.id]) {
    const row = record.products.find((p) => p.id === rowId);
    assert.equal(row.buildState, "created");
    assert.ok(row.shopify.gid);
  }
  assert.equal(record.products[0].shopify.gid, PRODUCT_GID, "the first product is as it was");
});

test("createProducts refuses a row that does not validate, and removeProduct takes only that row away", async () => {
  const { id } = await builtOnboarding();
  const { product } = await agent.saveProduct(id, "", { ...HAT_ROW, sizes: [] }, { by: "dan" });
  assert.equal(product.validation.ok, false);
  await assert.rejects(() => agent.createProducts(id, product.id, { by: "dan" }), /has not passed validation/);
  const after = await agent.removeProduct(id, product.id, { by: "dan" });
  assert.deepEqual(after.products.map((p) => p.id), ["p1"]);
  assert.ok(after.products[0].shopify.gid, "the built product stays");
});

test("adoptStore gives a store the agent did not build a record with its code read from the SKUs", async () => {
  const shopify = fakeShopify({
    storeProducts: {
      title: "2. Livermore-Pleasanton Firefighters IAFF 1974",
      id: "222",
      gid: "gid://shopify/Collection/222",
      handle: "2-livermore-pleasanton-firefighters-iaff-1974",
      products: [
        { gid: "gid://shopify/Product/10", id: "10", title: "5.11 Pro T-Shirt", status: "ACTIVE", tags: ["LPF"], sku: "NL3600-L-NVY-LPF-F01" },
        { gid: "gid://shopify/Product/11", id: "11", title: "New Era Trucker", status: "ACTIVE", tags: ["Embroidered"], sku: "NE4030-OSFA-NVY-LPF-E01" },
        { gid: "gid://shopify/Product/12", id: "12", title: "Gift card", status: "DRAFT", tags: [], sku: "" }
      ]
    }
  });
  harness({ shopify });

  const record = await agent.adoptStore("222", { by: "dan" });
  assert.ok(record.adopted, "marked as a store the agent did not build");
  assert.equal(record.department.name, "Livermore-Pleasanton Firefighters IAFF 1974");
  assert.equal(record.department.storeOrdinal, 2);
  assert.equal(record.collection.gid, "gid://shopify/Collection/222");
  assert.equal(record.collection.id, "222");
  assert.equal(record.collection.title, "2. Livermore-Pleasanton Firefighters IAFF 1974");
  assert.deepEqual([record.department.code.value, record.department.code.approved, record.department.code.source], ["LPF", true, "store"]);
  assert.equal(record.status, "complete");
  assert.equal(record.products.length, 0);

  // Adopting again finds the same record; the Departments page knows it is not the agent's to delete.
  const again = await agent.adoptStore("gid://shopify/Collection/222", { by: "dan" });
  assert.equal(again.id, record.id);
  const info = await agent.storeInfo("222");
  assert.equal(info.onboardingId, record.id);
  assert.equal(info.adopted, true);
  assert.equal(info.builtByAgent, false);
  assert.equal(info.deletable, false);
  await assert.rejects(() => agent.deleteStore("222", { confirmName: "2. Livermore-Pleasanton Firefighters IAFF 1974", by: "dan" }), /not built by the Onboarding Agent/);

  // A row saved on it validates under the store's own code.
  const { product } = await agent.saveProduct(record.id, "", HAT_ROW, { by: "dan" });
  assert.equal(product.validation.ok, true, (product.validation.errors || []).join("; "));
  assert.match(product.validation.skuPreview[0], /-LPF-E01$/);
});

test("a store whose products carry no code waits for the operator to type it", async () => {
  const shopify = fakeShopify({
    storeProducts: { title: "Pinehurst Fire", id: "333", gid: "gid://shopify/Collection/333", handle: "pinehurst-fire", products: [{ gid: "gid://shopify/Product/1", id: "1", title: "Tee", status: "DRAFT", tags: [], sku: "" }] }
  });
  harness({ shopify });
  await seedVacavilleOnList();

  const record = await agent.adoptStore("333", { by: "dan" });
  assert.equal(record.department.code.approved, false);
  assert.equal(record.department.storeOrdinal, 1);
  assert.equal(record.collection.title, "Pinehurst Fire");
  await assert.rejects(() => agent.saveProduct(record.id, "", HAT_ROW, { by: "dan" }), /Approve the department code/);
  // Another department's code is refused; the store's own is approved in place.
  await assert.rejects(() => agent.adoptStore("333", { code: "VAC", by: "dan" }), /belongs to "Vacaville Fire Department"/);
  const approved = await agent.adoptStore("333", { code: "pin", by: "dan" });
  assert.equal(approved.id, record.id);
  assert.deepEqual([approved.department.code.value, approved.department.code.approved, approved.department.code.source], ["PIN", true, "manual"]);
  const { product } = await agent.saveProduct(record.id, "", HAT_ROW, { by: "dan" });
  assert.match(product.validation.skuPreview[0], /-PIN-E01$/);
});

test("the build refuses to start while a row has not passed validation", async () => {
  harness();
  await seedVacavilleOnList();
  const created = await agent.createOnboarding({ payload: { departmentName: DEPARTMENT } });
  await agent.runSetup(created.id, { by: "dan" });
  await agent.saveProducts(created.id, [{ ...TEE_ROW, colors: ["Fire Engine Red"] }], { by: "dan" });
  await agent.startBuild(created.id, { wait: true });
  const record = await store.getOnboarding(created.id);
  assert.equal(record.build.state, "failed");
  assert.equal(record.status, "build-error");
  assert.match(record.build.error, /has not passed validation/);
});

/* ---------------------------------------------------------------------------
   §12 final check
   ------------------------------------------------------------------------- */

test("final check stays open until the shared settings are confirmed, then completes", async () => {
  const { deps, id, record } = await builtOnboarding({ liveProducts: 1 });

  // The build's own final check ran and left it open: §8 is only proposed.
  assert.notEqual(record.status, "complete");
  assert.ok(record.report.missingInformation.some((m) => /Mega Menu/.test(m)));
  assert.ok(record.report.missingInformation.some((m) => /Shopify Flow/.test(m)));
  assert.ok(record.report.missingInformation.some((m) => /Helium/.test(m)));
  assert.ok(record.report.missingInformation.some((m) => /Locksmith lock is not confirmed/.test(m)));
  // §12 "Needs Dan" always carries the six standing items.
  for (const item of rules.NEEDS_DAN_ALWAYS) assert.ok(record.report.needsDan.includes(item), item);
  assert.ok(record.report.completed.some((c) => c.includes(COLLECTION_TITLE)));

  await agent.recordLock(id, { secretLink: "https://fnsimple.com/collections/1-vacaville-fire-department?ls=abc123", by: "dan" });
  // applied:false is what the finish card sends now the scope is granted: the
  // agent performs the insert rather than recording one it never made.
  await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: false });
  await agent.approveSharedSetting(id, "flow", { by: "dan" });
  deps.helium.checkAllForms = fakeHelium({ present: true }).checkAllForms;
  await agent.approveSharedSetting(id, "helium", { by: "dan" });
  const verified = await agent.verifySharedSettings(id, { by: "dan" });
  assert.equal(verified.sharedSettings.megaMenu.status, "verified");
  /* Every one of the 108 entries in the live megamenu is named without the
     collection's "N." ordinal, so inserting "1. Vacaville Fire Department"
     would be the only odd one out — and would then fail to verify. */
  assert.equal(verified.sharedSettings.megaMenu.proposal.title, MENU_ITEM_TITLE);
  assert.ok(deps.shopify.liveMenuTitles().includes(MENU_ITEM_TITLE), JSON.stringify(deps.shopify.liveMenuTitles()));
  assert.equal(verified.sharedSettings.helium.status, "verified");
  assert.equal(verified.sharedSettings.flow.status, "confirmed");
  assert.deepEqual(
    verified.approvals.filter((a) => ["menu", "flow", "helium"].includes(a.kind)).map((a) => a.kind),
    ["menu", "flow", "helium"]
  );

  const checked = await agent.finalCheck(id, { by: "dan" });
  assert.deepEqual(checked.report.missingInformation, []);
  assert.equal(checked.status, "complete");
  assert.ok(checked.report.completed.some((c) => c.includes("secret link")));
  assert.ok(checked.report.driveDocUrl, "the report is saved to the department folder");
  assert.ok(agent.reportHtml(checked).includes("1. Completed"));
});

/* The Mega Menu is the one shared setting the agent can now write itself, so
   the record's own word for it stopped being evidence. These three pin what
   counts as proof. */

const MENU_LINK = "https://fnsimple.com/collections/1-vacaville-fire-department?ls=abc123";
// §8a: the menu item is named without the collection's ordinal.
const MENU_ITEM_TITLE = "Vacaville Fire Department";

// Everything except the menu, so the menu alone decides the verdict.
async function settleAllButTheMenu(deps, id) {
  await agent.recordLock(id, { secretLink: MENU_LINK, by: "dan" });
  await agent.approveSharedSetting(id, "flow", { by: "dan" });
  deps.helium.checkAllForms = fakeHelium({ present: true }).checkAllForms;
  await agent.approveSharedSetting(id, "helium", { by: "dan" });
}

test("a menu item recorded as applied but absent from the live menu never passes", async () => {
  const { deps, id } = await builtOnboarding({ liveProducts: 1 });
  await settleAllButTheMenu(deps, id);

  // "I did this" on a menu nobody edited. The console used to send exactly
  // this from the finish button, which recorded an item it never created.
  await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: true });
  assert.equal((await store.getOnboarding(id)).sharedSettings.megaMenu.status, "applied");

  const checked = await agent.finalCheck(id, { by: "dan" });
  assert.notEqual(checked.status, "complete");
  assert.ok(
    checked.report.missingInformation.some((m) => /Mega Menu/.test(m) && /not there/.test(m)),
    JSON.stringify(checked.report.missingInformation)
  );
  assert.equal(checked.report.completed.some((c) => /Mega Menu carries/.test(c)), false);
});

test("a menu item added by hand is proof as soon as the live menu shows it", async () => {
  const { deps, id } = await builtOnboarding({ liveProducts: 1 });
  await settleAllButTheMenu(deps, id);

  deps.shopify.addMenuTitleByHand(MENU_ITEM_TITLE);
  await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: true });

  const checked = await agent.finalCheck(id, { by: "dan" });
  assert.equal(checked.status, "complete", JSON.stringify(checked.report.missingInformation));
  assert.ok(checked.report.completed.some((c) => /Mega Menu carries/.test(c) && /read back from the live menu/.test(c)));
  // The read-back is the same proof verifySharedSettings records.
  assert.equal(checked.sharedSettings.megaMenu.status, "verified");
});

test("a menu that cannot be read falls back to what was recorded, and says so", async () => {
  const { deps, id } = await builtOnboarding({ liveProducts: 1, shopifyOptions: { megaMenuAvailable: false } });
  await settleAllButTheMenu(deps, id);

  // No scope, so the checklist is the only path and Dan's word is all there is.
  await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: true });

  const checked = await agent.finalCheck(id, { by: "dan" });
  assert.equal(checked.status, "complete", JSON.stringify(checked.report.missingInformation));
  const line = checked.report.completed.find((c) => /Mega Menu/.test(c));
  assert.match(line, /could not be read back to prove it/);
});

/* ---------------------------------------------------------------------------
   The finish path against the real insert, over the live 108-entry menu.

   Everything above stubs proposeMegaMenuInsert/applyMegaMenuInsert, so the
   staleness check — the one thing standing between "Dan approved" and a write
   to a setting every department shares — was never in the picture.
   ------------------------------------------------------------------------- */

/* The placeholder proposeSharedSettings stores when readMegaMenu was not
   available at build time: index 0, both neighbours "", no newItem. */
function placeholderMenuProposal(record) {
  return {
    insertAfter: "",
    insertBefore: "",
    index: 0,
    title: record.collection.title,
    url: "",
    newItem: null,
    collectionHandle: record.collection.handle || "",
    collectionGid: record.collection.gid || ""
  };
}

test("the finish inserts into the live menu directly above the first public store", async (t) => {
  t.after(resetRealMegaMenu);
  const { deps, id } = await builtOnboarding({ liveProducts: 1, shopifyOptions: { realMenu: true } });
  await settleAllButTheMenu(deps, id);

  const before = deps.shopify.storeItemTitles();
  const expectedIndex = before.indexOf("FN Simple Merch");
  assert.ok(expectedIndex > 0, "the live menu lists the public stores after the departments");

  const after = await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: false });
  assert.equal(after.sharedSettings.megaMenu.status, "applied", after.sharedSettings.megaMenu.error || "");
  assert.ok(after.sharedSettings.megaMenu.menuItemId, "the item id comes back from the write");

  const titles = deps.shopify.storeItemTitles();
  assert.equal(titles.length, before.length + 1);
  assert.equal(titles[expectedIndex], MENU_ITEM_TITLE, "named like the other entries, and placed among them");
  assert.deepEqual(titles.filter((x) => x !== MENU_ITEM_TITLE), before, "every existing entry survives, in order");

  const verified = await agent.verifySharedSettings(id, { by: "dan" });
  assert.equal(verified.sharedSettings.megaMenu.status, "verified");
  const checked = await agent.finalCheck(id, { by: "dan" });
  assert.equal(checked.status, "complete", JSON.stringify(checked.report.missingInformation));
});

/*
 * A record built while the menu could not be read holds a placeholder, not a
 * position Dan approved. Carrying it over made the staleness check fire on
 * every finish — the agent reported "the Mega Menu changed since the proposal
 * was approved" about a menu that had not changed at all, and fell back to the
 * checklist with nothing wrong.
 */
test("a build that could not read the menu is not mistaken for an approval that went stale", async (t) => {
  t.after(resetRealMegaMenu);
  const { deps, id } = await builtOnboarding({ liveProducts: 1, shopifyOptions: { realMenu: true } });
  await settleAllButTheMenu(deps, id);
  await store.updateOnboarding(id, (r) => {
    r.sharedSettings.megaMenu.proposal = placeholderMenuProposal(r);
    r.sharedSettings.megaMenu.status = "manual";
    return r;
  });

  const before = deps.shopify.storeItemTitles();
  const after = await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: false });

  assert.equal(after.sharedSettings.megaMenu.status, "applied", after.sharedSettings.megaMenu.error || "");
  assert.equal(after.sharedSettings.megaMenu.error, "");
  const titles = deps.shopify.storeItemTitles();
  assert.equal(titles[before.indexOf("FN Simple Merch")], MENU_ITEM_TITLE);
});

/* A position Dan really did approve, that really did move, is still refused —
   the guard is narrowed to placeholders, not removed. */
test("a menu that moved under an approved proposal is still refused, in words that name both positions", async (t) => {
  t.after(resetRealMegaMenu);
  const { deps, id } = await builtOnboarding({ liveProducts: 1, shopifyOptions: { realMenu: true } });
  await settleAllButTheMenu(deps, id);
  await store.updateOnboarding(id, (r) => {
    r.sharedSettings.megaMenu.proposal = {
      ...r.sharedSettings.megaMenu.proposal,
      insertAfter: "A Department That Moved",
      newItem: { title: MENU_ITEM_TITLE, type: "COLLECTION", url: `/collections/${r.collection.handle}` }
    };
    return r;
  });

  const before = deps.shopify.storeItemTitles();
  const after = await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: false });

  assert.equal(after.sharedSettings.megaMenu.status, "manual");
  assert.match(after.sharedSettings.megaMenu.error, /changed since the proposal was approved/);
  assert.deepEqual(deps.shopify.storeItemTitles(), before, "nothing was written");
  // An absent neighbour reads as "nothing", never as an item named "null".
  assert.doesNotMatch(after.sharedSettings.megaMenu.error, /"null"/);
});

/*
 * When the write does not happen, the checklist is the instruction Dan
 * follows. It was whatever the build stored, so a record built before the menu
 * item lost its "N." prefix told him to create "1. Vacaville Fire Department"
 * — the only entry out of 109 named that way.
 */
test("the manual checklist is re-derived at finish, not replayed from the build", async () => {
  // No scope, so the checklist is the only path and the only instruction.
  const { deps, id } = await builtOnboarding({ liveProducts: 1, shopifyOptions: { megaMenuAvailable: false } });
  await settleAllButTheMenu(deps, id);
  await store.updateOnboarding(id, (r) => {
    r.sharedSettings.megaMenu.checklist = [`Name the item exactly "${r.collection.title}".`];
    r.sharedSettings.megaMenu.proposal = { ...r.sharedSettings.megaMenu.proposal, title: r.collection.title };
    return r;
  });

  const after = await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: false });
  assert.equal(after.sharedSettings.megaMenu.status, "manual");
  const checklist = after.sharedSettings.megaMenu.checklist;
  // The collection IS named with the ordinal and the link step says so; it is
  // the menu ITEM that must not carry it.
  const naming = checklist.find((line) => /Name the item exactly/.test(line));
  assert.match(naming, new RegExp(`exactly "${MENU_ITEM_TITLE}"`));
  assert.doesNotMatch(naming, new RegExp(`"${COLLECTION_TITLE}"`), "the ordinal never names the menu item");
  assert.ok(checklist.some((line) => line.includes(`Link it to "${COLLECTION_TITLE}"`)), "the link still points at the collection by its real title");
  assert.equal(after.sharedSettings.megaMenu.proposal.title, MENU_ITEM_TITLE);
});

/* ---------------------------------------------------------------------------
   13 Oct 2026: the Mega Menu wiped from outside, then written into.

   16:17 the final check read every store. ~17:12 something outside the agent
   rewrote the menu keeping only its top level. 19:43 the agent proposed into
   the empty Store list ("index 0, nothing above, nothing below"); 19:44 the
   finish wrote Store = [the new store], called it saved "read back from the
   live menu", and the record completed. Replayed here on the real menu code.
   ------------------------------------------------------------------------- */

test("THE INCIDENT: a menu wiped from outside is never written to, never completes, and can be put back", async (t) => {
  t.after(resetRealMegaMenu);
  // 16:17 — the build reads the full menu, which becomes the last good copy.
  const { deps, id } = await builtOnboarding({ liveProducts: 1, shopifyOptions: { realMenu: true } });
  const full = deps.shopify.storeItemTitles();
  assert.equal(full.length, 107);
  assert.equal((await agent.menuHealth({ fresh: true })).healthy, true);

  // ~17:12 — the outside rewrite.
  deps.shopify.changeMenuOutsideTheAgent(wipeMenu);

  // 19:43 — the empty Store list is read, and nothing is proposed from it.
  const proposed = await agent.proposeSharedSettings(id, { by: "dan" });
  const blocked = proposed.sharedSettings.megaMenu;
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.error, /^The Mega Menu looks wiped: the Store list has 0 stores; the last good read \(.+ UTC\) had 107\.$/);
  assert.equal(blocked.health.storeCount, 0);
  assert.equal(blocked.health.baselineCount, 107);
  assert.equal(blocked.health.missing.length, 50, "the record keeps the first 50 titles");
  assert.equal(blocked.health.missing[0], "Blank Uniforms");
  assert.equal(blocked.proposal.newItem, null, "no position was read off the wiped menu");
  assert.match(blocked.checklist[0], /^Restore the Mega Menu first\. The Mega Menu looks wiped/);
  assert.ok(proposed.events.some((e) => e.type === "warning" && /^Mega Menu NOT proposed — it looks wiped: the Store list has 0 stores/.test(e.message)));

  // 19:44 — Finish: the menu, Flow and Helium, then the final check.
  await settleAllButTheMenu(deps, id);
  const approved = await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: false });
  assert.equal(approved.sharedSettings.megaMenu.status, "blocked");
  assert.equal(deps.shopify.menuWrites(), 0, "menuUpdate was never sent");
  assert.deepEqual(deps.shopify.storeItemTitles(), []);
  assert.ok(approved.events.some((e) => e.type === "warning" && /^Mega Menu NOT changed — it looks wiped: the Store list has 0 stores/.test(e.message)));

  const checked = await agent.finalCheck(id, { by: "dan" });
  assert.notEqual(checked.status, "complete");
  assert.ok(
    checked.report.missingInformation.some((m) => /^The Mega Menu's Store list is not confirmed healthy: The Store list has 0 stores; .* Restore it, or accept it as it is, before finishing\.$/.test(m)),
    JSON.stringify(checked.report.missingInformation)
  );
  assert.equal(checked.report.completed.some((c) => /Mega Menu carries/.test(c)), false);

  // The way out: put everything back from the copy, then finish for real.
  const health = await agent.menuHealth({ fresh: true });
  assert.equal(health.healthy, false);
  assert.equal(health.missing.length, 107 + 27 + 3, "every store, the nested items and Contact's three");
  const restored = await agent.restoreMegaMenu({ by: "dan" });
  assert.equal(restored.restored.length, 137);
  assert.deepEqual(restored.skipped, []);
  assert.equal(restored.health.healthy, true);
  assert.deepEqual(deps.shopify.storeItemTitles(), full, "every store back, in its place");

  const after = await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: false });
  assert.equal(after.sharedSettings.megaMenu.status, "applied", after.sharedSettings.megaMenu.error);
  assert.equal(after.sharedSettings.megaMenu.health, null, "a healthy write clears the blocked state");
  assert.equal(deps.shopify.storeItemTitles()[full.indexOf("FN Simple Merch")], MENU_ITEM_TITLE);
  // The card no longer says "restore first", and names where the item went
  // rather than the placeholder proposed off the wiped menu.
  assert.equal(after.sharedSettings.megaMenu.checklist.some((step) => /^Restore the Mega Menu first/.test(step)), false, after.sharedSettings.megaMenu.checklist[0]);
  assert.equal(after.sharedSettings.megaMenu.proposal.insertBefore, "FN Simple Merch");
  assert.equal(after.sharedSettings.megaMenu.proposal.index, full.indexOf("FN Simple Merch"));
  assert.equal(after.sharedSettings.megaMenu.proposal.newItem.title, MENU_ITEM_TITLE);
  const done = await agent.finalCheck(id, { by: "dan" });
  assert.equal(done.status, "complete", JSON.stringify(done.report.missingInformation));
});

test("a blocked record that turns verified drops the restore-first step", async (t) => {
  t.after(resetRealMegaMenu);
  const { deps, id } = await builtOnboarding({ liveProducts: 1, shopifyOptions: { realMenu: true } });
  const full = JSON.parse(JSON.stringify(require("./fixtures/megamenu-live.json")));
  deps.shopify.changeMenuOutsideTheAgent(wipeMenu);
  const blocked = (await agent.proposeSharedSettings(id, { by: "dan" })).sharedSettings.megaMenu;
  assert.match(blocked.checklist[0], /^Restore the Mega Menu first/);

  // Dan rebuilds the stores by hand, the new one included, and verifies.
  deps.shopify.changeMenuOutsideTheAgent((menu) => {
    const stores = full.items.find((i) => i.title === "Store").items.filter((i) => i.title !== DEPARTMENT);
    const at = stores.findIndex((i) => i.title === "FN Simple Merch");
    stores.splice(at, 0, { id: "gid://shopify/MenuItem/990777", title: MENU_ITEM_TITLE, type: "COLLECTION", url: "/collections/1-vacaville-fire-department", resourceId: COLLECTION_GID, tags: [], items: [] });
    menu.items.find((i) => i.title === "Store").items = stores;
    return menu;
  });
  const verified = (await agent.verifySharedSettings(id, { by: "dan" })).sharedSettings.megaMenu;
  assert.equal(verified.status, "verified");
  assert.equal(verified.health, null);
  assert.equal(verified.checklist.some((step) => /^Restore the Mega Menu first/.test(step)), false);
  assert.ok(verified.checklist.length > 0, "the hand checklist itself stays");
});

test("a healthy read clears a blocked proposal", async (t) => {
  t.after(resetRealMegaMenu);
  const { deps, id } = await builtOnboarding({ liveProducts: 1, shopifyOptions: { realMenu: true } });
  const full = JSON.parse(JSON.stringify(require("./fixtures/megamenu-live.json")));
  deps.shopify.changeMenuOutsideTheAgent(wipeMenu);
  assert.equal((await agent.proposeSharedSettings(id, { by: "dan" })).sharedSettings.megaMenu.status, "blocked");

  // Dan rebuilds the stores by hand in Shopify admin.
  deps.shopify.changeMenuOutsideTheAgent((menu) => {
    menu.items.find((i) => i.title === "Store").items = full.items.find((i) => i.title === "Store").items.filter((i) => i.title !== DEPARTMENT);
    return menu;
  });
  const again = (await agent.proposeSharedSettings(id, { by: "dan" })).sharedSettings.megaMenu;
  assert.equal(again.status, "proposed");
  assert.equal(again.health, null);
  assert.equal(again.error, "");
  assert.equal(again.proposal.insertBefore, "FN Simple Merch");
});

test("accepting the menu as it is clears the alarm; an empty Store list cannot be accepted", async (t) => {
  t.after(resetRealMegaMenu);
  const { deps } = await builtOnboarding({ shopifyOptions: { realMenu: true } });
  // Dan really did retire twenty stores at once — over the 11-store line.
  deps.shopify.changeMenuOutsideTheAgent((menu) => {
    const store = menu.items.find((i) => i.title === "Store");
    let retired = 0;
    store.items = store.items.filter((item) => !(item.type === "COLLECTION" && !(item.items || []).length && retired++ < 20));
    return menu;
  });
  const alarm = await agent.menuHealth({ fresh: true });
  assert.equal(alarm.healthy, false);
  assert.equal(alarm.missing.length, 20);

  const accepted = await agent.acceptMenuBaseline({ by: "Dan" });
  assert.equal(accepted.healthy, true);
  assert.equal(accepted.storeCount, 87);
  assert.deepEqual(accepted.baseline && { by: accepted.baseline.by, reason: accepted.baseline.reason, storeCount: accepted.baseline.storeCount }, { by: "Dan", reason: "accepted", storeCount: 87 });

  deps.shopify.changeMenuOutsideTheAgent(wipeMenu);
  await assert.rejects(() => agent.acceptMenuBaseline({ by: "Dan" }), (error) => {
    assert.equal(error.code, "BAD_REQUEST");
    assert.match(error.message, /The Store list has 0 stores/);
    return true;
  });
  assert.equal((await agent.menuHealth({ fresh: true })).baseline.storeCount, 87, "the accepted copy is still the one to restore from");
});

test("a write that dropped items is saved but flagged, naming them", async () => {
  const { deps, id } = await builtOnboarding({ liveProducts: 1 });
  let given = null;
  deps.shopify.applyMegaMenuInsert = async (menu, proposal, options) => {
    given = options;
    return {
      applied: true,
      alreadyPresent: false,
      menuItemId: "gid://shopify/MenuItem/50",
      index: 3,
      lostItems: [{ id: "gid://shopify/MenuItem/701", title: "Ripon Fire District" }],
      before: menu,
      after: fakeMenu([proposal.newItem.title])
    };
  };
  const after = await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: false });
  assert.ok(given?.baseline?.menu, "the write is judged against the last good copy");
  assert.equal(after.sharedSettings.megaMenu.status, "applied");
  assert.match(after.sharedSettings.megaMenu.error, /removed 1 item\(s\) that were in the menu before it: "Ripon Fire District"/);
  assert.ok(after.events.some((e) => e.type === "warning" && /removed 1 item\(s\) that were there before: "Ripon Fire District"/.test(e.message)));
  const history = await menuGuard.listHistory();
  assert.ok(history.some((name) => /-before-insert\.json$/.test(name)), "a restore point from before the write");
  assert.ok(history.some((name) => /-after-insert\.json$/.test(name)), "and one from after it");
});

test("the report says whose word Flow rests on, never that the agent saw the condition", async () => {
  const { deps, id } = await builtOnboarding({ liveProducts: 1 });
  await settleAllButTheMenu(deps, id);
  deps.shopify.addMenuTitleByHand(MENU_ITEM_TITLE);
  await agent.approveSharedSetting(id, "megaMenu", { by: "dan", applied: true });

  const checked = await agent.finalCheck(id, { by: "dan" });
  assert.ok(
    checked.report.completed.includes(`Shopify Flow confirmed by dan for "${DEPARTMENT}" — Flow has no API, so the agent cannot read it back.`),
    JSON.stringify(checked.report.completed)
  );
  assert.equal(checked.report.completed.some((c) => /Flow condition carries/.test(c)), false);
});


const SECRET_LINK = "https://fnsimple.com/collections/1-vacaville-fire-department?ls=abc123";

/* §7/§12: a recorded secret link used to be all it took to report a store as
   locked. These three cases all record one and must still not pass. */

test("a store still visible to the public is never reported as locked", async () => {
  const { id } = await builtOnboarding({
    liveProducts: 16,
    lockAccess: { closedToPublic: false, publicProductLinks: 16, reason: "The collection page shows 16 product link(s) to the public (HTTP 200); the lock is not hiding them." }
  });
  await agent.recordLock(id, { secretLink: SECRET_LINK, by: "dan" });
  const checked = await agent.finalCheck(id, { by: "dan" });

  assert.notEqual(checked.status, "complete");
  assert.equal(checked.report.completed.some((c) => /Private store lock in place/.test(c)), false, "a leaking store is not 'in place'");
  assert.ok(checked.report.warnings.some((w) => /still visible to the public/.test(w)), JSON.stringify(checked.report.warnings));
  assert.equal(checked.lock.access.closedToPublic, false);
  assert.equal(checked.lock.access.publicProductLinks, 16);
});

test("a secret link that opens nothing keeps the onboarding open", async () => {
  const { id } = await builtOnboarding({ liveProducts: 8, lockAccess: { closedToPublic: true, opensWithSecretLink: false, reason: "The secret link showed no products, so it does not open the store." } });
  await agent.recordLock(id, { secretLink: SECRET_LINK, by: "dan" });
  const checked = await agent.finalCheck(id, { by: "dan" });

  assert.notEqual(checked.status, "complete");
  assert.ok(checked.report.warnings.some((w) => /does not open it/.test(w)), JSON.stringify(checked.report.warnings));
});

test("a lock that cannot be checked from outside is not confirmed private", async () => {
  const { id } = await builtOnboarding({
    liveProducts: 8,
    lockAccess: { checked: false, closedToPublic: null, reason: "Could not read https://fnsimple.com/collections/1-vacaville-fire-department: ECONNRESET" }
  });
  await agent.recordLock(id, { secretLink: SECRET_LINK, by: "dan" });
  const checked = await agent.finalCheck(id, { by: "dan" });

  assert.notEqual(checked.status, "complete");
  assert.ok(checked.report.missingInformation.some((m) => /not confirmed private/.test(m)), JSON.stringify(checked.report.missingInformation));
  // An unchecked verdict is never written to the record as if it were one.
  assert.equal(checked.lock.access.checkedAt, "");
});

test("a Draft-only store cannot prove or disprove the lock, and does not block on it", async () => {
  /* Found by running a real build: the agent's first live lock reported
     closedToPublic=true and opensWithSecretLink=false, and BOTH were
     meaningless — all four products were Draft, so the storefront showed
     nothing with or without a lock. §9.2 guarantees that state at build time,
     so blocking here would gate every onboarding on an impossibility. */
  const { id } = await builtOnboarding({
    lockAccess: { closedToPublic: true, opensWithSecretLink: false, reason: "should never be consulted while everything is Draft" }
  });
  await agent.recordLock(id, { secretLink: SECRET_LINK, by: "dan" });
  const checked = await agent.finalCheck(id, { by: "dan" });

  assert.equal(
    checked.report.warnings.some((w) => /does not open it/.test(w)),
    false,
    "a Draft store must not be reported as a broken secret link"
  );
  const recheck = checked.report.needsDan.find((n) => /After pricing and publishing/.test(n));
  assert.ok(recheck, `expected a post-launch re-check item: ${JSON.stringify(checked.report.needsDan)}`);
  /* "open  signed out to confirm the store is private" — the instruction is
     useless without the link, and this branch never gets as far as the
     storefront check that used to be the only thing filling it in. */
  assert.match(recheck, /open https:\/\/\S+\/collections\/\S+ signed out/);
  // And the unprovable verdict is never written to the record as if it were one.
  assert.equal(checked.lock.access.checkedAt, "");
});

test("a lock proven to work is reported with the evidence, not just the link", async () => {
  const { id } = await builtOnboarding({ liveProducts: 1 });
  await agent.recordLock(id, { secretLink: SECRET_LINK, by: "dan" });
  const checked = await agent.finalCheck(id, { by: "dan" });

  const line = checked.report.completed.find((c) => /Private store lock in place/.test(c));
  assert.ok(line, JSON.stringify(checked.report.completed));
  assert.match(line, /the public sees none of the 1 product\(s\)/);
  assert.match(line, /the secret link opens the store/);
  assert.equal(checked.lock.access.closedToPublic, true);
  assert.ok(checked.lock.access.checkedAt);
});

/* The live set-up: Registration is the one form whose JSON the agent can
   read; the other two are not configured, so they cannot be read at all. */
function heliumWithForms(forms) {
  return {
    ...realHelium,
    async checkAllForms(tag) {
      return forms.map((form, i) => ({ id: `form${i}`, index: 3, insertAfter: "Suisun City Fire Department", insertBefore: "Vallejo Fire Department", total: 12, similar: [], checkedAt: new Date().toISOString(), tag, ...form }));
    }
  };
}

const UNREADABLE = { public: false, error: "Helium form is not configured" };

test("Dan can confirm Helium by hand, exactly as he confirms Flow", async () => {
  /* Helium has no write API and only one of its three form ids is known, so
     "verified" — every form read back carrying the tag — can never be reached.
     Requiring it meant no onboarding could ever finish. Flow, equally
     unautomatable, has always been satisfied by Dan saying he did it.
     Since 13 Oct 2026 his word covers only the forms the agent CANNOT read:
     the one it can read has to carry the tag (refused below otherwise). */
  const helium = heliumWithForms([
    { label: "Edit Account", ...UNREADABLE },
    { label: "Registration", public: true, present: true, exactCase: true },
    { label: "Registration backup copy", ...UNREADABLE }
  ]);
  const { id } = await builtOnboarding({ liveProducts: 1, helium });

  const after = await agent.approveSharedSetting(id, "helium", { by: "Dan" });
  assert.equal(after.sharedSettings.helium.status, "confirmed");
  assert.equal(after.sharedSettings.helium.confirmedBy, "Dan");
  assert.ok(after.sharedSettings.helium.confirmedAt);

  const checked = await agent.finalCheck(id, { by: "Dan" });
  assert.ok(
    checked.report.completed.some((c) => /Helium forms confirmed by Dan/.test(c)),
    JSON.stringify(checked.report.completed)
  );
  assert.equal(
    checked.report.missingInformation.some((m) => /Helium/.test(m)),
    false,
    "a confirmed Helium must not keep blocking the onboarding"
  );
});

test("a Helium read that finds every form still reports the stronger verdict", async () => {
  const { id } = await builtOnboarding({ liveProducts: 1 });
  agent.setDeps({ helium: fakeHelium({ present: true }) });
  const after = await agent.approveSharedSetting(id, "helium", { by: "Dan" });
  assert.equal(after.sharedSettings.helium.status, "verified", "read-back beats attestation");
  assert.equal(after.sharedSettings.helium.confirmedBy, "");
});

/* 13 Oct 2026: the Registration form was read at the finish, the tag was not
   on it, and the confirmation went through anyway — the box had been ticked
   "to do it later". A read that proves the tag missing now refuses it. */
test("a Helium form the agent just read without the tag refuses the confirmation and says what to type", async () => {
  const helium = heliumWithForms([
    { label: "Edit Account", ...UNREADABLE },
    { label: "Registration", public: true, present: false, exactCase: false },
    { label: "Registration backup copy", ...UNREADABLE }
  ]);
  const { id } = await builtOnboarding({ liveProducts: 1, helium });
  const before = await store.getOnboarding(id);

  await assert.rejects(() => agent.approveSharedSetting(id, "helium", { by: "Dan" }), (error) => {
    assert.equal(error.code, "HELIUM_TAG_MISSING");
    assert.equal(
      error.message,
      `Helium's Registration form does not have "${DEPARTMENT}" yet — the agent just read it. Insert exactly '${DEPARTMENT}' between 'Suisun City Fire Department' and 'Vallejo Fire Department' (position 4 of 13). Save it in Helium, then confirm again. If you saved it within the last minute, wait a moment: Helium can take a minute to publish.`
    );
    return true;
  });

  const after = await store.getOnboarding(id);
  assert.deepEqual(after.sharedSettings.helium, before.sharedSettings.helium, "the Helium status is unchanged");
  assert.deepEqual(after.approvals, before.approvals, "no approval is recorded");
  const last = after.events[after.events.length - 1];
  assert.equal(last.type, "warning");
  assert.equal(last.message, `Helium confirmation refused: Registration does not carry "${DEPARTMENT}".`);
  assert.equal(after.events.filter((e) => /Helium confirmation refused/.test(e.message)).length, 1, "one note, nothing else");

  const checked = await agent.finalCheck(id, { by: "Dan" });
  assert.notEqual(checked.status, "complete");
  assert.ok(checked.report.missingInformation.some((m) => /Helium forms .* are not confirmed/.test(m)));
});

test("a tag spelled with different capitals is refused too, with the spelling to fix", async () => {
  const helium = heliumWithForms([
    { label: "Registration", public: true, present: true, exactCase: false, matched: { label: "Vacaville fire department", value: "Vacaville fire department" } }
  ]);
  const { id } = await builtOnboarding({ liveProducts: 1, helium });
  await assert.rejects(() => agent.approveSharedSetting(id, "helium", { by: "Dan" }), (error) => {
    assert.equal(error.code, "HELIUM_TAG_MISSING");
    assert.match(error.message, new RegExp(`^Helium's Registration form does not have "${DEPARTMENT}" spelled exactly that way yet`));
    assert.match(error.message, new RegExp(`Present as "Vacaville fire department" .* correct it to exactly "${DEPARTMENT}"`));
    return true;
  });
});

test("a form that answered without a Department field is not proof either way, so Dan's word stands", async () => {
  const helium = heliumWithForms([{ label: "Registration", public: true, present: false, exactCase: false, error: "The form has no Department field" }]);
  const { id } = await builtOnboarding({ liveProducts: 1, helium });
  const after = await agent.approveSharedSetting(id, "helium", { by: "Dan" });
  assert.equal(after.sharedSettings.helium.status, "confirmed");
});

test("final check catches a product Shopify says is ACTIVE or carries another department's tag", async () => {
  const shopify = fakeShopify({ order: [] });
  const { id } = await builtOnboarding({ shopify });
  const snapshot = await shopify.productSnapshot();
  shopify.productSnapshot = async () => ({ ...snapshot, status: "ACTIVE", tags: [...snapshot.tags, "BSH"] });

  const record = await agent.finalCheck(id, { by: "dan" });
  assert.notEqual(record.status, "complete");
  assert.ok(record.report.warnings.some((w) => /is ACTIVE, not Draft/.test(w)));
  assert.ok(record.report.warnings.some((w) => /another department's tag: BSH/.test(w)));
});

test("a blocker the report files under warnings is still listed as unresolved", async () => {
  /* Ripon's hat: its images uploaded, then a deploy cut the build before they
     were bound to the variant. "no front image" is classified as a warning, so
     with nothing under missing information the finish card showed no blocker
     and pressing finish looked like a dead button. */
  const shopify = fakeShopify({ order: [] });
  const { id } = await builtOnboarding({ shopify });
  const snapshot = await shopify.productSnapshot();
  shopify.productSnapshot = async () => ({ ...snapshot, variants: snapshot.variants.map((v) => ({ ...v, image: null })) });

  const record = await agent.finalCheck(id, { by: "dan" });
  assert.notEqual(record.status, "complete");
  const line = record.report.unresolved.find((u) => /has no front image for/.test(u));
  assert.ok(line, `unresolved: ${JSON.stringify(record.report.unresolved)}`);
  assert.ok(record.report.warnings.includes(line), "it is still reported where it was");
  for (const missing of record.report.missingInformation) assert.ok(record.report.unresolved.includes(missing), missing);
});

/* ---------------------------------------------------------------------------
   The router over real HTTP
   ------------------------------------------------------------------------- */

async function withServer(run, { jsonBodyLimit } = {}) {
  const app = express();
  // No parser of the app's own: the router parses its JSON itself, at the
  // limit server.js shares, and that is what these tests exercise.
  // The router refuses to build without a gate, so the pass-through used in
  // tests is explicit rather than implied by omission.
  const openGate = (req, res, next) => next();
  app.use(
    "/api",
    createOnboardingRouter({
      requireAdminToken: openGate,
      upload: multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 50 } }),
      ...(jsonBodyLimit ? { jsonBodyLimit } : {})
    })
  );
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("the router creates, reads and 404s an onboarding over HTTP", async () => {
  harness();
  await withServer(async (base) => {
    const form = new FormData();
    form.append("payload", JSON.stringify({ departmentName: DEPARTMENT, state: "CA", by: "dan" }));
    form.append("policies", new Blob([Buffer.from("policy bytes")], { type: "application/pdf" }), "uniform-policy.pdf");

    const created = await fetch(`${base}/api/onboardings`, { method: "POST", body: form });
    assert.equal(created.status, 201);
    const { onboarding } = await created.json();
    assert.equal(onboarding.department.name, DEPARTMENT);
    assert.equal(onboarding.packet.files.length, 1);

    const read = await fetch(`${base}/api/onboardings/${onboarding.id}`);
    assert.equal(read.status, 200);
    assert.equal((await read.json()).onboarding.id, onboarding.id);

    const list = await fetch(`${base}/api/onboardings`);
    assert.equal(list.status, 200);
    assert.equal((await list.json()).onboardings.length, 1);

    const missing = await fetch(`${base}/api/onboardings/2026-01-01-nowhere-00000000.json`);
    assert.equal(missing.status, 404);
    assert.match((await missing.json()).error, /was not found/);

    const nonsense = await fetch(`${base}/api/onboardings/..%2Fetc%2Fpasswd`);
    assert.equal(nonsense.status, 404);

    // A traversal attempt on an asset id is refused before the blob layer.
    const traversal = await fetch(`${base}/api/onboardings/${onboarding.id}/assets/..%2F..%2F${onboarding.id}`);
    assert.equal(traversal.status, 404);

    const asset = await fetch(`${base}/api/onboardings/${onboarding.id}/assets/${onboarding.packet.files[0].assetId}`);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("cache-control"), "private, max-age=300");
    assert.equal(asset.headers.get("content-type"), "application/pdf");
    assert.equal(await asset.text(), "policy bytes");

    const badBody = await fetch(`${base}/api/onboardings/${onboarding.id}/products`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ products: "nope" })
    });
    assert.equal(badBody.status, 400);

    const unknownTable = await fetch(`${base}/api/reference/not-a-table`);
    assert.equal(unknownTable.status, 404);

    const colors = await fetch(`${base}/api/reference/color-codes`);
    assert.equal(colors.status, 200);
    assert.ok((await colors.json()).rows.some((row) => row.code === "NVY"));
  });
});

const JSON_POST = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const JSON_PUT = (body) => ({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("the Products step saves a list longer than Express's default 100 KB body (Noroton Heights, 2026-11-17)", async () => {
  const { id } = await readyForProducts();
  await withServer(async (base) => {
    /* 120 rows carrying what the console echoes back on every save (the
       store profile, the validation, the notes): about 1 KB a row in prod.
       At 109 rows Dan's list could not be saved at all. */
    const products = Array.from({ length: 120 }, (_, i) => ({ ...TEE_ROW, id: `p${i + 1}`, notes: `row ${i + 1} ${"x".repeat(900)}` }));
    const body = JSON.stringify({ products });
    assert.ok(body.length > 100 * 1024, `the body must be over 100 KB to prove anything (${body.length})`);
    const saved = await fetch(`${base}/api/onboardings/${id}/products`, JSON_PUT({ products }));
    const text = await saved.text();
    assert.equal(saved.status, 200, text);
    assert.equal(JSON.parse(text).onboarding.products.length, 120);
  });
});

test("a body over the router's limit is a JSON 413 that says so, not an HTML 500", async () => {
  const { id } = await readyForProducts();
  await withServer(
    async (base) => {
      const refused = await fetch(`${base}/api/onboardings/${id}/products`, JSON_PUT({ products: [{ ...TEE_ROW, notes: "x".repeat(4096) }] }));
      assert.equal(refused.status, 413);
      assert.equal(refused.headers.get("content-type")?.split(";")[0], "application/json");
      assert.match((await refused.json()).error, /too much to save in one request/);
    },
    { jsonBodyLimit: "2kb" }
  );
});
const MENU_HEALTH_KEYS = ["available", "baseline", "checkedAt", "healthy", "message", "missing", "nestedMissing", "reasons", "storeCount"];

test("the menu-health routes answer the contract's shapes, and a Helium refusal is a 409", async (t) => {
  t.after(resetRealMegaMenu);
  const { deps, id } = await builtOnboarding({ liveProducts: 1, shopifyOptions: { realMenu: true } });
  await withServer(async (base) => {
    const healthy = await fetch(`${base}/api/onboardings/menu-health`);
    assert.equal(healthy.status, 200);
    const body = await healthy.json();
    assert.deepEqual(Object.keys(body).sort(), MENU_HEALTH_KEYS);
    assert.equal(body.available, true);
    assert.equal(body.healthy, true);
    assert.equal(body.storeCount, 107);
    assert.deepEqual(Object.keys(body.baseline).sort(), ["at", "by", "reason", "storeCount"]);
    assert.deepEqual([body.missing, body.nestedMissing, body.reasons, body.message], [[], 0, [], ""]);

    deps.shopify.changeMenuOutsideTheAgent(wipeMenu);
    const cached = await (await fetch(`${base}/api/onboardings/menu-health`)).json();
    assert.equal(cached.checkedAt, body.checkedAt, "answered from the read a moment ago");
    const fresh = await (await fetch(`${base}/api/onboardings/menu-health?fresh=1`)).json();
    assert.deepEqual(Object.keys(fresh).sort(), MENU_HEALTH_KEYS);
    assert.equal(fresh.healthy, false);
    assert.equal(fresh.storeCount, 0);
    assert.equal(fresh.baseline.storeCount, 107);
    assert.deepEqual(fresh.missing[0], { title: "Blank Uniforms", url: "/collections/fn-simple-blank-uniforms", parentTitle: "Store" });
    assert.equal(fresh.nestedMissing, 27);
    assert.match(fresh.message, /^The Mega Menu looks wiped: /);
    assert.ok(fresh.reasons.length >= 1);

    const refused = await fetch(`${base}/api/onboardings/menu-health/accept`, JSON_POST({ by: "Dan" }));
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /0 stores/);

    const restore = await fetch(`${base}/api/onboardings/menu-health/restore`, JSON_POST({ by: "Dan" }));
    assert.equal(restore.status, 200);
    const restored = await restore.json();
    assert.deepEqual(Object.keys(restored).sort(), ["health", "restored", "skipped"]);
    assert.equal(restored.restored.length, 137);
    assert.equal(typeof restored.restored[0], "string");
    assert.deepEqual(restored.skipped, []);
    assert.deepEqual(Object.keys(restored.health).sort(), MENU_HEALTH_KEYS);
    assert.equal(restored.health.healthy, true);

    const accept = await fetch(`${base}/api/onboardings/menu-health/accept`, JSON_POST({ by: "Dan" }));
    assert.equal(accept.status, 200);
    const accepted = await accept.json();
    assert.deepEqual(Object.keys(accepted).sort(), MENU_HEALTH_KEYS);
    assert.equal(accepted.baseline.by, "Dan");
    assert.equal(accepted.baseline.reason, "accepted");

    agent.setDeps({ helium: heliumWithForms([{ label: "Registration", public: true, present: false, exactCase: false }]) });
    const helium = await fetch(`${base}/api/onboardings/${id}/shared-settings/helium/approve`, JSON_POST({ by: "Dan" }));
    assert.equal(helium.status, 409);
    const heliumBody = await helium.json();
    assert.match(heliumBody.error, /^Helium's Registration form does not have "Vacaville Fire Department" yet/);
    // The console tells this refusal from any other 409 by its code.
    assert.equal(heliumBody.code, "HELIUM_TAG_MISSING");
  });
});

test("menu-health with an unreadable menu raises no alarm, and there is nothing to restore without a copy", async () => {
  harness({ shopifyOptions: { megaMenuAvailable: false } });
  await withServer(async (base) => {
    const health = await (await fetch(`${base}/api/onboardings/menu-health?fresh=1`)).json();
    assert.deepEqual(Object.keys(health).sort(), MENU_HEALTH_KEYS);
    assert.equal(health.available, false);
    assert.equal(health.healthy, true);
    assert.equal(health.message, "");
    assert.equal(health.baseline, null);

    const restore = await fetch(`${base}/api/onboardings/menu-health/restore`, JSON_POST({ by: "Dan" }));
    assert.equal(restore.status, 400);
    assert.match((await restore.json()).error, /no saved copy of the Mega Menu/);
  });
});

/* ---------------------------------------------------------------------------
   Deleting a store the agent built
   ------------------------------------------------------------------------- */

async function builtStore({ products, menu = { available: true, removed: 1 }, lock = { id: 4242 }, readMegaMenu = null } = {}) {
  const shopify = fakeShopify();
  if (readMegaMenu) shopify.readMegaMenu = readMegaMenu;
  const calls = { deletedProducts: [], deletedCollections: [], menu: [], locks: [], trashed: [] };
  shopify.storeProducts = async () => ({
    title: COLLECTION_TITLE,
    products: products || [
      { gid: "gid://shopify/Product/1", id: "1", title: "Tee", status: "DRAFT", tags: ["VAC"], otherCollections: [] },
      { gid: "gid://shopify/Product/2", id: "2", title: "Hat", status: "DRAFT", tags: ["VAC"], otherCollections: [] },
      { gid: "gid://shopify/Product/3", id: "3", title: "Shared polo", status: "DRAFT", tags: ["VAC"], otherCollections: ["FN Simple Merch"] },
      { gid: "gid://shopify/Product/4", id: "4", title: "Stray tee", status: "DRAFT", tags: ["ZTFD"], otherCollections: [] }
    ]
  });
  shopify.deleteProduct = async (gid) => calls.deletedProducts.push(gid);
  shopify.deleteCollection = async (gid) => calls.deletedCollections.push(gid);
  shopify.removeMegaMenuItemsFor = async (gid) => {
    calls.menu.push(gid);
    return menu;
  };
  const drive = fakeDrive();
  drive.trashFile = async (id) => calls.trashed.push(id);
  const locksmith = {
    ...fakeLocksmith(),
    configured: () => true,
    findLockForCollection: async () => lock,
    deleteLock: async (id) => calls.locks.push(id)
  };
  harness({ shopify, drive, locksmith });
  await referenceTables.upsertRows("department-codes", [{ code: "VAC", agency: DEPARTMENT, state: "CA" }], { source: "onboarding" });
  const created = await agent.createOnboarding({ payload: { departmentName: DEPARTMENT, state: "CA" } });
  await store.updateOnboarding(created.id, (r) => {
    r.department.code = { ...r.department.code, value: "VAC", approved: true };
    r.collection = { ...r.collection, id: "111", gid: COLLECTION_GID, title: COLLECTION_TITLE };
    r.drive = { ...r.drive, departmentFolderId: "dept-folder", departmentFolderUrl: "https://drive.test/dept-folder", productionFolderId: "print-folder", productionFolderUrl: "https://drive.test/print-folder" };
    return r;
  });
  return { id: created.id, calls };
}

test("storeInfo gives the Drive links for a store the agent built, and nothing for older stores", async () => {
  await builtStore();
  const info = await agent.storeInfo("111");
  assert.equal(info.builtByAgent, true);
  assert.equal(info.deletable, true);
  assert.equal(info.code, "VAC");
  assert.deepEqual(info.drive, { departmentFolderUrl: "https://drive.test/dept-folder", productionFolderUrl: "https://drive.test/print-folder" });
  const older = await agent.storeInfo("555");
  assert.equal(older.builtByAgent, false);
  assert.equal(older.deletable, false);
});

test("deleteStore removes the products, collection, menu item, lock, Drive folders, code row and record", async () => {
  const { id, calls } = await builtStore();
  const result = await agent.deleteStore("111", { confirmName: COLLECTION_TITLE, by: "dan" });

  assert.equal(result.deleted, true);
  assert.deepEqual(calls.menu, [COLLECTION_GID]);
  assert.deepEqual(calls.locks, [4242]);
  assert.deepEqual(
    calls.deletedProducts,
    ["gid://shopify/Product/1", "gid://shopify/Product/2", "gid://shopify/Product/4"],
    "a product shared with another collection is kept; one built here by mistake is not orphaned"
  );
  assert.match(result.done.join("\n"), /another department .*: Stray tee \(ZTFD\)/);
  assert.deepEqual(calls.deletedCollections, [COLLECTION_GID]);
  assert.deepEqual(calls.trashed, ["dept-folder", "print-folder"]);
  assert.match(result.manual.join("\n"), /"Shared polo" was left in Shopify — it is also in FN Simple Merch/);
  assert.match(result.manual.join("\n"), /Helium/);
  assert.deepEqual(result.failed, []);
  const rows = await referenceTables.departmentCodeRows();
  assert.ok(!rows.some((r) => r.code === "VAC"), "the code is freed");
  await assert.rejects(() => store.getOnboarding(id));
});

test("deleteStore leaves a wiped Mega Menu alone, says so, and still deletes everything else", async () => {
  const { calls } = await builtStore({ readMegaMenu: async () => ({ available: true, menu: wipeMenu(fakeMenu()) }) });
  const result = await agent.deleteStore("111", { confirmName: COLLECTION_TITLE, by: "dan" });
  assert.deepEqual(calls.menu, [], "removeMegaMenuItemsFor is never called on a wiped menu");
  assert.match(
    result.manual.join("\n"),
    /The Mega Menu looks wiped, so the agent did not touch it: the Store list has 0 stores\. Once it is restored, remove "1\. Vacaville Fire Department" from it by hand if it is there\./
  );
  assert.deepEqual(calls.deletedCollections, [COLLECTION_GID]);
  assert.equal(result.deleted, true);
});

test("deleteStore refuses older stores, a wrong name, and any store with an Active product", async () => {
  await builtStore({ products: [{ gid: "gid://shopify/Product/1", id: "1", title: "Tee", status: "ACTIVE", tags: ["VAC"], otherCollections: [] }] });
  await assert.rejects(() => agent.deleteStore("555", { confirmName: "x" }), /Only stores built by the Onboarding Agent/);
  await assert.rejects(() => agent.deleteStore("111", { confirmName: "Vacaville" }), /Type the store name exactly/);
  await assert.rejects(() => agent.deleteStore("111", { confirmName: DEPARTMENT }), /1 product\(s\) are Active and selling \(Tee\)/);
});

test("a failed step keeps the record so nothing is orphaned, and a refused lock becomes a manual step", async () => {
  const { id, calls } = await builtStore();
  const real = agent;
  // The collection delete fails; the lock API refuses.
  const shopify = fakeShopify();
  shopify.storeProducts = async () => ({ title: COLLECTION_TITLE, products: [] });
  shopify.removeMegaMenuItemsFor = async () => ({ available: true, removed: 0 });
  shopify.deleteCollection = async () => {
    throw new Error("Shopify said no");
  };
  agent.setDeps({
    shopify,
    drive: { ...fakeDrive(), trashFile: async (f) => calls.trashed.push(f) },
    locksmith: { ...fakeLocksmith(), configured: () => true, findLockForCollection: async () => ({ id: 7 }), deleteLock: async () => { throw new Error("404"); } }
  });
  const result = await real.deleteStore("111", { confirmName: DEPARTMENT });
  assert.equal(result.deleted, false);
  assert.match(result.failed.join("\n"), /Collection: Shopify said no/);
  assert.match(result.manual.join("\n"), /Delete Locksmith lock 7 .* by hand/);
  assert.match(result.manual.join("\n"), /record was kept/);
  assert.ok(await store.getOnboarding(id), "the record survives a partial delete");
});

test("the lock step keeps the lock already on the collection instead of making a second one", async () => {
  let creates = 0;
  const locksmith = {
    ...fakeLocksmith(),
    configured: () => true,
    findLockForCollection: async (collectionId) => (collectionId === "111" ? { _id: 852901 } : null),
    createCollectionLock: async () => {
      creates += 1;
      return { id: 999, secretCode: "x", secretLink: "https://fnsimple.com/x" };
    }
  };
  harness({ locksmith });
  const created = await agent.createOnboarding({ payload: { departmentName: DEPARTMENT, state: "CA" } });
  await store.updateOnboarding(created.id, (r) => {
    r.department.code = { ...r.department.code, value: "VAC", approved: true };
    r.collection = { ...r.collection, id: "111", gid: COLLECTION_GID, title: COLLECTION_TITLE };
    r.lock = { ...r.lock, status: "created", locksmithLockId: "", secretLink: "https://fnsimple.com/first" };
    return r;
  });
  const record = await agent.createLock(created.id, { by: "dan" });
  assert.equal(creates, 0, "no second lock");
  assert.equal(record.lock.locksmithLockId, "852901", "the existing lock's _id is recorded");
  assert.equal(record.lock.secretLink, "https://fnsimple.com/first");
});

test("deleteStore deletes a lock Locksmith returns with _id", async () => {
  const { calls } = await builtStore({ lock: { _id: 852901 } });
  const result = await agent.deleteStore("111", { confirmName: COLLECTION_TITLE, by: "dan" });
  assert.deepEqual(calls.locks, [852901]);
  assert.match(result.done.join(" "), /Deleted Locksmith lock 852901/);
});

test("deleteStore finishes a delete whose collection is already gone", async () => {
  const { id, calls, deps } = await builtStore();
  const shopify = deps?.shopify;
  // The first attempt removed the collection, then a Drive failure kept the record.
  agent.setDeps({ shopify: { ...(shopify || fakeShopify()), storeProducts: async () => { throw new Error("Collection gid://shopify/Collection/111 was not found in Shopify."); }, removeMegaMenuItemsFor: async () => ({ available: true, removed: 0 }) } });
  const result = await agent.deleteStore("111", { confirmName: COLLECTION_TITLE, by: "dan" });
  assert.match(result.done.join(" "), /already deleted/);
  assert.deepEqual(calls.deletedCollections, [], "nothing to delete twice");
  assert.deepEqual(calls.locks, [4242], "the lock still goes");
  assert.deepEqual(calls.trashed, ["dept-folder", "print-folder"], "the folders still go");
  await assert.rejects(() => store.getOnboarding(id), "the record goes once everything else did");
});

test("the mockups use the department's own logos, and nothing asks for print-ready files", async () => {
  /* Ezaz, 2026-10-12: the agent builds the store from the logos; Omni's print
     files are not its business. Even with matching files sitting in the Omni
     Printer folder, none is fetched, and no row, event or report mentions
     one. */
  const seen = [];
  const base = fakeMockups();
  const mockups = {
    ...base,
    async renderProductMockups(args) {
      seen.push(Object.fromEntries(Object.entries(args.artwork || {}).map(([code, art]) => [code, art.name])));
      return base.renderProductMockups(args);
    }
  };
  const { deps, id, record } = await builtOnboarding({ mockups });
  assert.equal(record.build.state, "complete", record.build.error || "");
  // TEE_ROW is F01/B01 and F02/B01; the only packet artwork is the scramble logo.
  assert.deepEqual(seen[0], { F01: "VFD-scramble.png", F02: "VFD-scramble.png", B01: "VFD-scramble.png" });
  assert.deepEqual(deps.drive.calls.downloads, [], "no print file was downloaded");
  const tee = record.products[0];
  assert.equal(tee.validation.ok, true);
  const checked = await agent.finalCheck(id, { by: "dan" });
  const said = [
    ...tee.validation.warnings,
    ...(checked.events || []).map((e) => e.message),
    ...checked.report.warnings,
    ...checked.report.missingInformation,
    ...checked.report.needsDan
  ];
  const asks = said.filter((m) => /print-ready|print file/i.test(m));
  assert.deepEqual(asks, []);
});

test("Redo images re-renders one product and swaps the images on its existing draft", async () => {
  let renders = 0;
  const base = fakeMockups();
  const mockups = { ...base, async renderProductMockups(args) { renders += 1; return base.renderProductMockups(args); } };
  const { deps, id, record } = await builtOnboarding({ mockups });
  assert.equal(renders, 1);
  const productsBefore = deps.shopify.calls.setProduct.length;
  const replaced = [];
  deps.shopify.replaceProductImages = async (gid, images) => {
    replaced.push({ gid, count: images.length });
    return { removed: 4, added: images.length };
  };
  const result = await agent.redoProductImages(id, record.products[0].id, { by: "dan", wait: true });
  assert.ok(result.started !== false, JSON.stringify(result));
  const after = await store.getOnboarding(id);
  assert.equal(after.build.state, "complete", after.build.error || "");
  assert.equal(renders, 2, "the mockups were made again");
  assert.equal(deps.shopify.calls.setProduct.length, productsBefore, "no second product was created");
  assert.deepEqual(replaced.map((r) => r.gid), [record.products[0].shopify.gid]);
  assert.ok(replaced[0].count > 0);
  assert.equal(after.products[0].replaceImages, undefined, "the flag is cleared once done");
});

test("Redo images leaves one copy of each image in Product Images — the older ones go to the trash", async () => {
  const { deps, id, record } = await builtOnboarding();
  deps.shopify.replaceProductImages = async (gid, images) => ({ removed: 8, added: images.length });
  const firstIds = record.products[0].mockups.map((m) => m.driveFileId);
  // Drive as it stands: every image uploaded so far, plus a file Dan put there himself.
  const listOther = deps.drive.listFilesInFolder;
  deps.drive.listFilesInFolder = async (folderId) =>
    folderId === "folder-Product Images"
      ? [...deps.drive.calls.images.map((c, i) => ({ id: `img-${i + 1}`, name: c.name })), { id: "dans-own", name: "size-chart.png" }]
      : listOther(folderId);
  const trashed = [];
  deps.drive.trashFile = async (fileId) => trashed.push(fileId);

  await agent.redoProductImages(id, record.products[0].id, { by: "dan", wait: true });

  const after = await store.getOnboarding(id);
  assert.equal(after.build.state, "complete", after.build.error || "");
  assert.deepEqual(trashed.sort(), [...firstIds].sort(), "exactly the replaced copies were trashed");
  const kept = after.products[0].mockups.map((m) => m.driveFileId);
  assert.ok(kept.every((fileId) => fileId && !trashed.includes(fileId)), "the new copies stay");
  assert.ok(!trashed.includes("dans-own"), "files with other names are never touched");
});

test("a logo picked for a placement is the one the mockups use", async () => {
  const seen = [];
  const base = fakeMockups();
  const mockups = {
    ...base,
    async renderProductMockups(args) {
      seen.push(Object.fromEntries(Object.entries(args.artwork || {}).map(([code, art]) => [code, art.name])));
      return base.renderProductMockups(args);
    }
  };
  const { id } = await builtOnboarding({ productionFiles: [], mockups });
  const withArt = await agent.addFiles(id, { files: [packetFile("files", "station-back.png", "image/png")], kind: "artwork", by: "dan" });
  const back = withArt.packet.files.find((f) => f.name === "station-back.png");
  const row = { ...withArt.products[0], styles: [], decorationMethod: "print", decorationCodes: "F01/B01", logoMap: { B01: back.assetId } };
  const saved = await agent.saveProducts(id, [row], { by: "dan" });
  assert.deepEqual(saved.products[0].logoMap, { B01: back.assetId }, "the pick is kept on the row");
  assert.deepEqual(saved.products[0].mockups, [], "a new pick clears the old images");
  await agent.redoProductImages(id, saved.products[0].id, { by: "dan", wait: true });
  const last = seen[seen.length - 1];
  assert.equal(last.B01, "station-back.png", JSON.stringify(last));
  assert.equal(last.F01, "VFD-scramble.png", "an unpicked placement keeps the default logo");
});

test("a packet file named for the code is that code's logo when none is picked", async () => {
  const seen = [];
  const base = fakeMockups();
  const mockups = {
    ...base,
    async renderProductMockups(args) {
      seen.push(Object.fromEntries(Object.entries(args.artwork || {}).map(([code, art]) => [code, art.name])));
      return base.renderProductMockups(args);
    }
  };
  const { id } = await builtOnboarding({ productionFiles: [], mockups });
  // Both are tagged "back" from their names; B01 is the file named for B01, not the first back file.
  const withArt = await agent.addFiles(id, {
    files: [packetFile("files", "REA-B02 agent.png", "image/png"), packetFile("files", "REA-B01 agent.png", "image/png")],
    kind: "artwork",
    by: "dan"
  });
  assert.deepEqual(
    withArt.packet.files.filter((f) => /REA-B/.test(f.name)).map((f) => f.role),
    ["back", "back"]
  );
  const row = { ...withArt.products[0], styles: [], decorationMethod: "print", decorationCodes: "F01/B01", logoMap: {} };
  const saved = await agent.saveProducts(id, [row], { by: "dan" });
  await agent.redoProductImages(id, saved.products[0].id, { by: "dan", wait: true });
  const last = seen[seen.length - 1];
  assert.equal(last.B01, "REA-B01 agent.png", JSON.stringify(last));
  assert.equal(last.F01, "VFD-scramble.png", "no file is named for F01, so the chest default stands");
});

test("a style the store has never sold is flagged on the row with Create the master", async () => {
  const { deps, id } = await readyForProducts();
  deps.shopify.findSourceProduct = async (style) => (style === "SS4500" ? null : { id: "gid://shopify/Product/1", title: "x", kind: "master" });
  const record = await agent.saveProducts(
    id,
    [{ id: "p1", brand: "Independent", styleNumber: "SS4500", type: "Hoodie", colors: ["Navy"], sizes: ["S", "M"], decorationMethod: "print", decorationCodes: "F01", fulfillment: "One Week Item" }],
    { by: "dan" }
  );
  const row = record.products[0];
  assert.equal(row.masterMissing, true);
  assert.equal(row.validation.ok, false);
  assert.match(row.validation.errors.join(" "), /no master product for SS4500.*Create the master/);
});

test("an unknown colour offers its proposed code and the nearest list colour, and one click fixes the row", async () => {
  const { id } = await readyForProducts();
  const row = { ...TEE_ROW, styles: [], decorationCodes: "F01/B01", colors: ["Deep Navy"] };
  const saved = await agent.saveProducts(id, [row], { by: "dan" });
  const issue = saved.products[0].colorIssues[0];
  assert.equal(issue.color, "Deep Navy");
  assert.ok(issue.code, "a code is proposed");
  assert.deepEqual(issue.nearest, { code: "NVY", color: "Navy" });
  assert.equal(saved.products[0].validation.ok, false);

  const fixed = await agent.proposeColor(id, { color: "Deep Navy", code: issue.code, by: "dan" });
  assert.equal(fixed.products[0].validation.ok, true, fixed.products[0].validation.errors.join("; "));
  assert.deepEqual(fixed.products[0].colorIssues, []);
  const pending = await referenceTables.pendingProposals("color-codes");
  assert.ok(!pending.some((p) => p.row.color === "Deep Navy"), "no stale proposal left for the colour");
});

test("switching a built row to another garment drops the old garment's product, images and master", async () => {
  const { id, record } = await builtOnboarding();
  const old = record.products[0];
  assert.ok(old.shopify?.gid && old.mockups.length && old.sourceProduct?.id);
  // The console sends the saved row back with the new garment typed on top.
  const switched = { ...old, brand: "Next Level", styleNumber: "NL3601", type: "Long Sleeve Shirt" };
  const saved = await agent.saveProducts(id, [switched], { by: "dan" });
  const row = saved.products[0];
  assert.ok(!row.shopify?.gid, "the old Shopify product is not the new garment's");
  assert.deepEqual(row.mockups || [], []);
  assert.ok(!row.sourceProduct?.id, "the old garment's master is not the new one's");
  assert.notEqual(row.buildState, "created");
});

test("Redo images that renders nothing keeps the product's existing Shopify images", async () => {
  let call = 0;
  const base = fakeMockups();
  const mockups = { ...base, async renderProductMockups(args) { call += 1; return call === 1 ? base.renderProductMockups(args) : []; } };
  const { deps, id, record } = await builtOnboarding({ mockups });
  let replaced = 0;
  deps.shopify.replaceProductImages = async () => {
    replaced += 1;
    return { removed: 4, added: 0 };
  };
  await agent.redoProductImages(id, record.products[0].id, { by: "dan", wait: true });
  assert.equal(replaced, 0, "nothing was deleted from Shopify");
  const after = await store.getOnboarding(id);
  assert.match(after.build.error || JSON.stringify(after.build.steps), /existing Shopify images were kept/);
  assert.equal(after.products[0].replaceImages, undefined, "the flag does not linger");
});

test("an interrupted image upload is finished on the same product, never a second product", async () => {
  const deps = harness();
  const realAttach = deps.shopify.attachMockups;
  let attachCalls = 0;
  deps.shopify.attachMockups = async (...a) => {
    attachCalls += 1;
    if (attachCalls === 1) throw new Error("SIGTERM during upload");
    return realAttach ? realAttach(...a) : [];
  };
  const replaced = [];
  deps.shopify.replaceProductImages = async (gid, images) => {
    replaced.push({ gid, n: images.length });
    return { removed: 1, added: images.length };
  };
  await seedVacavilleOnList();
  const created = await agent.createOnboarding({
    payload: { departmentName: DEPARTMENT, state: "CA" },
    files: { artwork: [packetFile("artwork", "VFD-scramble.png", "image/png")], policies: [packetFile("policies", "policy.pdf")] }
  });
  await agent.runSetup(created.id, { by: "dan" });
  await agent.saveProducts(created.id, [TEE_ROW], { by: "dan" });
  await agent.startBuild(created.id, { by: "dan", wait: true });
  const first = await store.getOnboarding(created.id);
  assert.ok(first.products[0].shopify.gid, "the product id was saved before the upload failed");
  assert.equal(first.products[0].replaceImages, true, "its images are still owed");
  const productsMade = deps.shopify.calls.setProduct.length;

  await agent.startBuild(created.id, { by: "dan", force: true, wait: true });
  const second = await store.getOnboarding(created.id);
  assert.equal(deps.shopify.calls.setProduct.length, productsMade, "no second product");
  assert.deepEqual(replaced.map((r) => r.gid), [first.products[0].shopify.gid], "the images were finished on the same product");
  assert.equal(second.products[0].replaceImages, undefined);
  assert.equal(second.products[0].buildState, "created");
});

test("an empty product row is not saved as a product", async () => {
  const { id } = await readyForProducts();
  const saved = await agent.saveProducts(id, [TEE_ROW, { id: "p2", brand: "", styleNumber: "", colors: [], sizes: [], styles: [] }], { by: "dan" });
  assert.deepEqual(saved.products.map((p) => p.id), ["p1"]);
  assert.match(saved.events[saved.events.length - 1].message, /1 product row\(s\) saved; 0 need attention/);
});

/* ---------------------------------------------------------------------------
   Another logo on this garment — a Style of the same product
   ------------------------------------------------------------------------- */

async function twoLogoStore(options = {}) {
  // No Omni print files yet, so every code's mockup uses a packet logo.
  const deps = harness({ productionFiles: [], ...options });
  await seedVacavilleOnList();
  const created = await agent.createOnboarding({
    payload: { departmentName: DEPARTMENT, state: "CA" },
    files: {
      artwork: [packetFile("artwork", "VFD-chest.png", "image/png"), packetFile("artwork", "VFD-ems.png", "image/png")],
      policies: [packetFile("policies", "policy.pdf")]
    }
  });
  await agent.runSetup(created.id, { by: "dan" });
  const record = await store.getOnboarding(created.id);
  const [chest, ems] = record.packet.files.filter((f) => f.kind === "artwork");
  const row = {
    ...TEE_ROW,
    colors: ["Navy"],
    styles: [],
    decorationMethod: "print",
    decorationCodes: "F01/B01",
    logoMap: { F01: chest.assetId },
    otherLogos: [{ logo: ems.assetId }]
  };
  return { deps, id: created.id, chest, ems, row };
}

test("another logo on the same garment is a Style of ONE product, not a second product", async () => {
  const { id, ems, row } = await twoLogoStore();
  const record = await agent.saveProducts(id, [row], { by: "dan" });
  assert.equal(record.products.length, 1);
  const tee = record.products[0];
  assert.equal(tee.validation.ok, true, tee.validation.errors.join(" "));
  assert.deepEqual(tee.styles.map((s) => s.decorationCodes), ["F01/B01", "F02/B01"]);
  assert.equal(tee.logoMap.F02, ems.assetId);
  assert.deepEqual(tee.validation.skuPreview, [
    "NL3600-S-NVY-VAC-F01/B01",
    "NL3600-S-NVY-VAC-F02/B01",
    "NL3600-M-NVY-VAC-F01/B01",
    "NL3600-M-NVY-VAC-F02/B01"
  ]);

  // The console sends the row back with no Style rows of its own: the Styles
  // are worked out again from the other logo, not lost.
  const again = await agent.saveProducts(id, [{ ...tee, styles: [] }], { by: "dan" });
  assert.deepEqual(again.products[0].styles.map((s) => s.decorationCodes), ["F01/B01", "F02/B01"]);
  assert.doesNotMatch(again.products[0].validation.warnings.join(" "), /Already built/);

  // Without the other logo it is a one-Style product again.
  const single = await agent.saveProducts(id, [{ ...again.products[0], styles: [], otherLogos: [] }], { by: "dan" });
  assert.deepEqual(single.products[0].styles, []);
  assert.equal(single.products[0].logoMap.F02, undefined);
  assert.deepEqual(single.products[0].validation.skuPreview, ["NL3600-S-NVY-VAC-F01/B01", "NL3600-M-NVY-VAC-F01/B01"]);
});

test("an other logo with no logo picked blocks the row and says why", async () => {
  const { id, row } = await twoLogoStore();
  const record = await agent.saveProducts(id, [{ ...row, otherLogos: [{ logo: "" }] }], { by: "dan" });
  assert.equal(record.products[0].validation.ok, false);
  assert.match(record.products[0].validation.errors.join(" "), /Style 2: pick which logo goes on the front/);
});

test("the build sends SKUs in garment order: an embroidered front before a printed back", async () => {
  // Noroton Heights, 2026-11-18: the row read E01/B01, Shopify got B01/E01.
  const { deps, id, chest, ems, row } = await twoLogoStore();
  const crew = { ...row, decorationMethod: "embroidery", decorationCodes: "E01/B01", placements: { E01: "F" }, logoMap: { E01: chest.assetId, B01: ems.assetId }, otherLogos: [] };
  const saved = await agent.saveProducts(id, [crew], { by: "dan" });
  assert.equal(saved.products[0].validation.ok, true, saved.products[0].validation.errors.join(" "));
  assert.deepEqual(saved.products[0].validation.skuPreview, ["NL3600-S-NVY-VAC-E01/B01", "NL3600-M-NVY-VAC-E01/B01"]);
  await agent.startBuild(id, { by: "dan", wait: true });
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.deepEqual(deps.shopify.calls.setProduct[0].variants.map((v) => v.sku), ["NL3600-S-NVY-VAC-E01/B01", "NL3600-M-NVY-VAC-E01/B01"]);
});

test("the build makes one product with a Style option; each Style's front shows its own logo, the shared back once", async () => {
  const seen = {};
  const base = fakeMockups();
  const mockups = {
    ...base,
    async renderProductMockups(args) {
      seen.artwork = Object.fromEntries(Object.entries(args.artwork).map(([code, art]) => [code, art.name]));
      const out = await base.renderProductMockups(args);
      // The back is the same in both Styles; the real renderer marks it so.
      for (const m of out) {
        if (m.style === "Style 2" && m.face === "back") m.sameAs = out.find((o) => o.style === "Style 1" && o.face === "back" && o.color === m.color).fileName;
      }
      return out;
    }
  };
  const { deps, id, row } = await twoLogoStore({ mockups });
  await agent.saveProducts(id, [row], { by: "dan" });
  await agent.startBuild(id, { by: "dan", wait: true });
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");

  assert.equal(deps.shopify.calls.setProduct.length, 1, "one product");
  const input = deps.shopify.calls.setProduct[0];
  assert.deepEqual(input.options.map((o) => o.name), [rules.OPTION_COLOR, rules.OPTION_SIZE, rules.OPTION_STYLE]);
  assert.deepEqual(input.options[2].values, ["Style 1", "Style 2"]);
  assert.equal(seen.artwork.F01, "VFD-chest.png");
  assert.equal(seen.artwork.F02, "VFD-ems.png", "Style 2's front uses the other logo");

  const images = deps.shopify.calls.attachMockups[0].images;
  assert.deepEqual(images.map((i) => i.alt), [
    `${input.title} — Navy Style 1 front`,
    `${input.title} — Navy Style 2 front`,
    `${input.title} — Navy Style 1 back`
  ]);
  const skuOf = (variantId) => input.variants[Number(variantId.split("/").pop()) - 1].sku;
  assert.deepEqual(images[0].variantIds.map(skuOf), ["NL3600-S-NVY-VAC-F01/B01", "NL3600-M-NVY-VAC-F01/B01"]);
  assert.deepEqual(images[1].variantIds.map(skuOf), ["NL3600-S-NVY-VAC-F02/B01", "NL3600-M-NVY-VAC-F02/B01"]);
  assert.equal(record.products[0].mockups.find((m) => m.style === "Style 2" && m.face === "back").sameAs, "VAC_NL3600_NVY_Style1_BACK.png");
});

/* Dan, 2026-10-23: "when I click redo images for that product, it processes
   through the whole build again just to update the single product's image" —
   and could it redo several at once after he has uploaded the blank photos. */
test("Redo images for some products runs only their steps and leaves the rest of the store alone", async () => {
  const rendered = [];
  const base = fakeMockups();
  const mockups = {
    ...base,
    async renderProductMockups(args) {
      rendered.push(args.product.id);
      return base.renderProductMockups(args);
    }
  };
  const { deps, id } = await builtOnboarding({ mockups });
  const hat = { id: "p2", brand: "Richardson", styleNumber: "R112", type: "Hat", title: "Snap Back Hat", colors: ["Navy"], sizes: ["OSFA"], decorationMethod: "embroidery", decorationCodes: "E01", fulfillment: "Non Stock Item" };
  const polo = { id: "p3", brand: "Port Authority", styleNumber: "K500", type: "Polo", title: "Silk Touch Polo", colors: ["Navy"], sizes: ["S", "M"], decorationMethod: "print", decorationCodes: "F01", fulfillment: "Non Stock Item" };
  const tee = (await store.getOnboarding(id)).products[0];
  const saved = await agent.saveProducts(id, [tee, hat, polo], { by: "dan" });
  assert.deepEqual(
    saved.products.map((p) => p.validation.ok),
    [true, true, true],
    JSON.stringify(saved.products.map((p) => p.validation.errors))
  );
  await agent.startBuild(id, { by: "dan", wait: true, force: true });
  const before = await store.getOnboarding(id);
  assert.equal(before.build.state, "complete", before.build.error || "");
  assert.equal(before.products.length, 3);
  /* Dan finished the store. An images-only run must leave it finished even
     though the final check would not pass it again (the fakes leave the
     shared settings unconfirmed): on 2026-10-27 the final check at the end
     of an images-only run demoted Truckee Meadows to "built-partial". */
  await store.updateOnboarding(id, (r) => {
    r.status = "complete";
    return r;
  });
  rendered.length = 0;
  const collections = deps.shopify.calls.collection.length;
  const created = deps.shopify.calls.setProduct.length;
  const replaced = [];
  deps.shopify.replaceProductImages = async (gid, images) => {
    replaced.push(gid);
    return { removed: 2, added: images.length };
  };

  const result = await agent.redoProductImages(id, ["p2", "p3"], { by: "dan", wait: true });
  assert.ok(result.started, JSON.stringify(result));
  const after = await store.getOnboarding(id);
  assert.equal(after.build.state, "complete", after.build.error || "");
  assert.deepEqual(rendered, ["p2", "p3"], "only the picked products were rendered again");
  assert.deepEqual(after.build.scope, { kind: "images", productIds: ["p2", "p3"] });
  assert.deepEqual(
    after.build.steps.map((s) => s.key),
    ["preflight", "mockups:p2", "mockups:p3", "products:p2", "products:p3"],
    "no collection, lock, other-product, shared-settings or final-check step"
  );
  assert.equal(deps.shopify.calls.collection.length, collections, "the collection was not touched");
  assert.equal(deps.shopify.calls.setProduct.length, created, "no product was created");
  assert.equal(replaced.length, 2, "both drafts got their new images");
  assert.equal(after.status, "complete", "an images-only run never changes where the store stands");
  assert.equal(after.phase, before.phase);
  assert.equal(after.report?.generatedAt, before.report?.generatedAt, "the report is not re-judged by an images-only run");
  assert.ok(after.products.every((p) => p.replaceImages === undefined), "no flag lingers");
  assert.deepEqual(after.products[0].mockups, before.products[0].mockups, "the untouched product kept its images");
  assert.match(after.events.at(-1).message, /^Images complete: 2 product\(s\) made again\.$/);

  // One product by itself, the way the row's own button asks.
  rendered.length = 0;
  await agent.redoProductImages(id, "p1", { by: "dan", wait: true });
  const one = await store.getOnboarding(id);
  assert.deepEqual(rendered, ["p1"]);
  assert.equal(one.build.state, "complete", one.build.error || "");
  assert.deepEqual(one.build.scope.productIds, ["p1"]);

  // Nothing to redo, or a row that is not there, is refused before anything runs.
  await assert.rejects(() => agent.redoProductImages(id, [], { by: "dan" }), /at least one product/);
  await assert.rejects(() => agent.redoProductImages(id, ["p9"], { by: "dan" }), /No product row "p9"/);
});

test("the router starts Redo images for several products in one call", async () => {
  const { deps, id } = await builtOnboarding();
  deps.shopify.replaceProductImages = async (gid, images) => ({ removed: 2, added: images.length });
  await withServer(async (base) => {
    const post = (body) =>
      fetch(`${base}/api/onboardings/${id}/redo-images`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const none = await post({ productIds: [] });
    assert.equal(none.status, 400);
    const unknown = await post({ productIds: ["p9"] });
    assert.equal(unknown.status, 400);
    const started = await post({ productIds: ["p1"] });
    assert.equal(started.status, 202);
    const payload = await started.json();
    assert.deepEqual(payload.build.scope, { kind: "images", productIds: ["p1"] });
    // The run goes on in the background; let it finish before the next test resets the fakes.
    while (agent.isBuildActive(id)) await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const after = await store.getOnboarding(id);
  assert.equal(after.build.state, "complete", after.build.error || "");
});

/* ---------------------------------------------------------------------------
   Update product — adding colours, sizes and logos to a product in Shopify
   ------------------------------------------------------------------------- */

// A one-colour, one-logo tee, built — what most of Noroton Heights' rows were.
async function builtOneLogoTee(options = {}) {
  const setup = await twoLogoStore(options);
  const row = { ...setup.row, otherLogos: [] };
  await agent.saveProducts(setup.id, [row], { by: "dan" });
  const built = await agent.startBuild(setup.id, { by: "dan", wait: true });
  assert.equal(built.started, true);
  const record = await store.getOnboarding(setup.id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  return { ...setup, row: record.products[0], record };
}

test("a built row that only gains a colour and a logo keeps its mockups and waits for Update product", async () => {
  const { id, ems, row, chest } = await builtOneLogoTee();
  assert.equal(row.mockups.length, 2);

  const saved = await agent.saveProducts(id, [{ ...row, colors: ["Navy", "Black"], otherLogos: [{ logo: ems.assetId }] }], { by: "dan" });
  const tee = saved.products[0];
  assert.equal(tee.validation.ok, true, tee.validation.errors.join(" "));
  assert.equal(tee.updatePending, true);
  assert.equal(tee.mockups.length, 2, "the pictures already made are still right");
  assert.match(tee.validation.warnings.join(" "), /Press Update product/);
  assert.doesNotMatch(tee.validation.warnings.join(" "), /Delete that draft/);

  // Swapping the logo it was built with is still a different product.
  const swapped = await agent.saveProducts(id, [{ ...tee, logoMap: { ...tee.logoMap, F01: ems.assetId }, otherLogos: [{ logo: chest.assetId }] }], { by: "dan" });
  assert.equal(swapped.products[0].updatePending, undefined);
  assert.deepEqual(swapped.products[0].mockups, []);
  assert.match(swapped.products[0].validation.warnings.join(" "), /Delete that draft/);
});

test("Update product adds the new colour and Style to the live product and rewrites nothing on it", async () => {
  const { deps, id, ems, row } = await builtOneLogoTee();
  deps.shopify.prices = { S: "20.00", M: "22.50" };
  const statusBefore = (await store.getOnboarding(id)).status;
  await agent.saveProducts(id, [{ ...row, colors: ["Navy", "Black"], otherLogos: [{ logo: ems.assetId }] }], { by: "dan" });

  const plan = await agent.productUpdatePlan(id, "p1");
  assert.equal(plan.ok, true, plan.problems.join(" "));
  assert.equal(plan.variants, 6, "Navy Style 2 (S, M) and Black in both Styles (S, M)");
  assert.equal(plan.addStyleOption, true);
  assert.deepEqual(plan.newColors, ["Black"]);
  assert.deepEqual(plan.newStyles, ["Style 2"]);
  assert.equal(plan.mockups, 3);
  assert.equal(deps.shopify.calls.addVariants.length, 0, "the plan writes nothing");

  const started = await agent.updateProducts(id, ["p1"], { by: "dan", wait: true });
  assert.equal(started.started, true);
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.deepEqual(record.build.scope, { kind: "update", productIds: ["p1"] });
  assert.deepEqual(record.build.steps.map((s) => s.key), ["preflight", "mockups:p1", "products:p1"]);
  assert.equal(record.status, statusBefore, "an update does not re-judge the store");

  // Never productSet again: that would reset every price and the status.
  assert.equal(deps.shopify.calls.setProduct.length, 1);
  assert.equal(deps.shopify.calls.duplicate.length, 1);
  assert.deepEqual(deps.shopify.calls.addOption.map((c) => c.option), [{ name: "Style", values: ["Style 1"] }]);
  assert.equal(deps.shopify.calls.addVariants.length, 1);
  const added = deps.shopify.calls.addVariants[0].variants;
  assert.deepEqual(
    added.map((v) => `${v.sku} @${v.price}`),
    [
      "NL3600-S-NVY-VAC-F02/B01 @20.00",
      "NL3600-M-NVY-VAC-F02/B01 @22.50",
      "NL3600-S-BLK-VAC-F01/B01 @20.00",
      "NL3600-S-BLK-VAC-F02/B01 @20.00",
      "NL3600-M-BLK-VAC-F01/B01 @22.50",
      "NL3600-M-BLK-VAC-F02/B01 @22.50"
    ],
    "each new variant takes the price of the same size"
  );
  assert.deepEqual(added[0].optionValues, [
    { optionName: "Color", name: "Navy" },
    { optionName: "Size", name: "S" },
    { optionName: "Style", name: "Style 2" }
  ]);

  // Only the new pictures are uploaded, each front bound to its new variants.
  assert.equal(deps.shopify.calls.attachMockups.length, 2);
  const images = deps.shopify.calls.attachMockups[1].images;
  const fronts = images.filter((image) => image.face === "front");
  assert.deepEqual(fronts.map((image) => image.alt).sort(), [
    "Next Level Cotton Tee — Black Style 1 front",
    "Next Level Cotton Tee — Black Style 2 front",
    "Next Level Cotton Tee — Navy Style 2 front"
  ]);
  for (const front of fronts) assert.equal(front.variantIds.length, 2, `${front.alt} is bound to its two sizes`);
  assert.ok(fronts.every((front) => front.variantIds.every((variantId) => /added-/.test(variantId))), "no variant that was already there is touched");

  const tee = record.products[0];
  assert.equal(tee.updatePending, undefined);
  assert.equal(tee.buildState, "created");
  assert.equal(tee.shopify.variantCount, 8);
  assert.doesNotMatch(tee.validation.warnings.join(" "), /Press Update product/);
  assert.ok(tee.mockups.every((m) => m.style), "the pictures made before the Styles are Style 1's");
  assert.equal(tee.mockups.filter((m) => m.face === "front").length, 4);

  // Run again: Shopify has everything, so nothing is drawn or created.
  await agent.updateProducts(id, ["p1"], { by: "dan", wait: true });
  const again = await store.getOnboarding(id);
  assert.equal(again.build.state, "complete", again.build.error || "");
  assert.deepEqual(again.build.steps.map((s) => s.state), ["complete", "skipped", "skipped"]);
  assert.equal(deps.shopify.calls.addVariants.length, 1);
  assert.equal(deps.shopify.calls.attachMockups.length, 2);
});

test("a new size on a built product takes its siblings' picture and draws nothing", async () => {
  const { deps, id, row } = await builtOneLogoTee();
  const rendered = [];
  const render = deps.mockups.renderProductMockups;
  deps.mockups.renderProductMockups = async (input) => {
    rendered.push(input.product.styleNumber);
    return render(input);
  };
  await agent.saveProducts(id, [{ ...row, sizes: ["S", "M", "L"] }], { by: "dan" });
  await agent.updateProducts(id, ["p1"], { by: "dan", wait: true });
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.deepEqual(rendered, [], "no mockup is drawn for a size");
  assert.deepEqual(deps.shopify.calls.addVariants[0].variants.map((v) => v.sku), ["NL3600-L-NVY-VAC-F01/B01"]);
  assert.equal(deps.shopify.calls.addOption.length, 0);
  assert.deepEqual(deps.shopify.calls.linkImages[0].links, [{ variantId: "gid://shopify/ProductVariant/added-1", mediaId: "media-NL3600-S-NVY-VAC-F01/B01" }]);
  assert.equal(deps.shopify.calls.attachMockups.length, 1, "nothing new is uploaded");
});

test("Update product adds no variant when its picture could not be made", async () => {
  const { deps, id, row } = await builtOneLogoTee();
  await agent.saveProducts(id, [{ ...row, colors: ["Navy", "Black"] }], { by: "dan" });
  deps.mockups.renderProductMockups = async () => [
    { color: "Black", colorCode: "BLK", style: null, face: "front", buffer: null, fileName: "VAC_NL3600_BLK_FRONT.png", path: "render-failed", reason: "No front blank for Black", warnings: ["No front blank for Black"] }
  ];
  await agent.updateProducts(id, ["p1"], { by: "dan", wait: true });
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "failed");
  assert.match(record.build.error, /No picture could be made for Black, so nothing was added/);
  assert.equal(deps.shopify.calls.addVariants.length, 0);
  assert.equal(record.products[0].buildState, "created", "the product is still what it was");
  assert.equal(record.products[0].updatePending, true);
});

test("updateProducts refuses a row that is not in Shopify or does not validate", async () => {
  const { id } = await builtOnboarding();
  const { product } = await agent.saveProduct(id, "", HAT_ROW, { by: "dan" });
  await assert.rejects(() => agent.updateProducts(id, [product.id], { by: "dan" }), /not in Shopify yet/);
  await assert.rejects(() => agent.updateProducts(id, [], { by: "dan" }), /at least one product/);
  await assert.rejects(() => agent.updateProducts(id, ["p9"], { by: "dan" }), /No product row "p9"/);
});

const LIVE_HAT = {
  id: "10",
  gid: "gid://shopify/Product/10",
  title: "New Era Trucker LPF",
  status: "ACTIVE",
  vendor: "Non Stock Item",
  tags: ["LPF", "Embroidered"],
  productType: "Hats",
  options: [
    { name: "Color", values: ["Navy", "Black"] },
    { name: "Size", values: ["OSFA"] }
  ],
  variants: [
    { id: "gid://shopify/ProductVariant/1", sku: "NE4030-OSFA-NVY-LPF-E01", price: "24.00", inventoryPolicy: "CONTINUE", selectedOptions: [{ name: "Color", value: "Navy" }, { name: "Size", value: "OSFA" }], image: { url: "https://cdn.test/navy.png" } },
    { id: "gid://shopify/ProductVariant/2", sku: "NE4030-OSFA-BLK-LPF-E01", price: "24.00", inventoryPolicy: "CONTINUE", selectedOptions: [{ name: "Color", value: "Black" }, { name: "Size", value: "OSFA" }], image: { url: "https://cdn.test/black.png" } }
  ],
  media: [],
  collections: [{ id: "222", gid: "gid://shopify/Collection/222", title: "2. Livermore-Pleasanton Firefighters IAFF 1974" }]
};

function olderStore(product = LIVE_HAT) {
  const shopify = fakeShopify({
    storeProducts: {
      title: "2. Livermore-Pleasanton Firefighters IAFF 1974",
      id: "222",
      gid: "gid://shopify/Collection/222",
      handle: "2-livermore-pleasanton-firefighters-iaff-1974",
      products: [{ gid: product.gid, id: product.id, title: product.title, status: "ACTIVE", tags: ["LPF"], sku: "NL3600-L-NVY-LPF-F01" }]
    }
  });
  shopify.productSnapshot = async () => product;
  return shopify;
}

test("a product the agent has no row for gets one read off its options and SKUs", async () => {
  const shopify = olderStore();
  harness({ shopify });

  const first = await agent.storeProductRow("222", "10", { by: "dan" });
  assert.ok(first.onboarding.adopted, "the store got its record on the way");
  const row = first.product;
  assert.deepEqual(
    [row.styleNumber, row.title, row.type, row.fulfillment, row.decorationMethod, row.decorationCodes],
    ["NE4030", "New Era Trucker LPF", "Hats", "Non Stock Item", "embroidery", "E01"]
  );
  assert.deepEqual(row.colors, ["Navy", "Black"]);
  assert.deepEqual(row.sizes, ["OSFA"]);
  assert.deepEqual(row.placements, { E01: "F" });
  assert.equal(row.shopify.gid, "gid://shopify/Product/10");
  assert.equal(row.buildState, "created");
  assert.equal(row.validation.ok, true, row.validation.errors.join(" "));
  assert.deepEqual(row.validation.skuPreview, ["NE4030-OSFA-NVY-LPF-E01", "NE4030-OSFA-BLK-LPF-E01"]);
  assert.equal(shopify.calls.setProduct.length, 0, "nothing is written to Shopify");

  // Opened again: the same row, not a second one.
  const again = await agent.storeProductRow("222", "gid://shopify/Product/10", { by: "dan" });
  assert.equal(again.product.id, row.id);
  assert.equal(again.onboarding.products.length, 1);

  // Nothing to add until the row gains something.
  const plan = await agent.productUpdatePlan(first.onboarding.id, row.id);
  assert.deepEqual([plan.ok, plan.variants], [true, 0]);
});

/* Dan, Sacramento, 2026-12-01: a hoodie made before the agent sells ten logos
   as Styles named after them ("SAC Fire (Embroidery)"…). Edit refused it
   because they were not "Style 1", "Style 2". */
test("a product made before the agent, with Styles named after its logos, takes a new logo beside them", async () => {
  const styles = ["LPF Crest (Embroidery)", "Station 6 (Embroidery)"];
  const variant = (n, style, sku, price) => ({
    id: `gid://shopify/ProductVariant/${n}`,
    sku,
    price,
    inventoryPolicy: "CONTINUE",
    selectedOptions: [{ name: "Style", value: style }, { name: "Size", value: "OSFA" }, { name: "Color", value: "Navy" }],
    image: { url: `https://cdn.test/${n}.png` }
  });
  const live = {
    ...LIVE_HAT,
    options: [{ name: "Style", values: styles }, { name: "Size", values: ["OSFA"] }, { name: "Color", values: ["Navy"] }],
    variants: [variant(1, styles[0], "NE4030-OSFA-NVY-LPF-E01", "24.00"), variant(2, styles[1], "NE4030-OSFA-NVY-LPF-E06", "29.00")]
  };
  const shopify = olderStore(live);
  harness({ shopify, productionFiles: [] });

  const first = await agent.storeProductRow("222", "10", { by: "dan" });
  const id = first.onboarding.id;
  const row = first.product;
  assert.equal(row.validation.ok, true, row.validation.errors.join(" "));
  assert.deepEqual(row.styles, [{ name: styles[0], decorationCodes: "E01" }, { name: styles[1], decorationCodes: "E06" }]);

  const withArt = await agent.addFiles(id, { files: [packetFile("files", "station-8.png", "image/png")], kind: "artwork", by: "dan" });
  const logo = withArt.packet.files.find((f) => f.name === "station-8.png");

  // The new Style needs the name shoppers will pick it by.
  const unnamed = await agent.saveProducts(id, [{ ...row, otherLogos: [{ logo: logo.assetId, spot: "F" }] }], { by: "dan" });
  assert.match(unnamed.products[0].validation.errors.join(" "), /give this logo the name shoppers will pick it by/);

  const saved = await agent.saveProducts(id, [{ ...row, otherLogos: [{ logo: logo.assetId, spot: "F", name: "Station 8 (Embroidery)" }] }], { by: "dan" });
  const hat = saved.products[0];
  assert.equal(hat.validation.ok, true, hat.validation.errors.join(" "));
  assert.equal(hat.updatePending, true);
  assert.deepEqual(hat.styles.map((s) => [s.name, s.decorationCodes]), [[styles[0], "E01"], [styles[1], "E06"], ["Station 8 (Embroidery)", "E02"]]);
  assert.equal(hat.logoMap.E02, logo.assetId);

  const plan = await agent.productUpdatePlan(id, hat.id);
  assert.equal(plan.ok, true, plan.problems.join(" "));
  assert.deepEqual([plan.variants, plan.addStyleOption, plan.newStyles, plan.mockups], [1, false, ["Station 8 (Embroidery)"], 1]);

  const started = await agent.updateProducts(id, [hat.id], { by: "dan", wait: true });
  assert.equal(started.started, true);
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.equal(shopify.calls.setProduct.length, 0, "the product is never rewritten");
  assert.equal(shopify.calls.addOption.length, 0, "it already has its Style option");
  assert.equal(shopify.calls.addVariants.length, 1);
  const added = shopify.calls.addVariants[0].variants;
  assert.deepEqual(added.map((v) => [v.sku, v.price]), [["NE4030-OSFA-NVY-LPF-E02", "24.00"]]);
  assert.deepEqual(added[0].optionValues, [
    { optionName: "Color", name: "Navy" },
    { optionName: "Size", name: "OSFA" },
    { optionName: "Style", name: "Station 8 (Embroidery)" }
  ]);
  const images = shopify.calls.attachMockups[0].images;
  const fronts = images.filter((image) => image.face === "front");
  assert.deepEqual(fronts.map((image) => image.alt), ["New Era Trucker LPF — Navy Station 8 (Embroidery) front"], "only the new logo is drawn");
  assert.deepEqual(fronts[0].variantIds, ["gid://shopify/ProductVariant/added-1"]);

  // A new colour of the logos it already sells cannot be drawn: no file for them.
  const done = record.products[0];
  await agent.saveProducts(id, [{ ...done, colors: ["Navy", "Black"] }], { by: "dan" });
  const colour = await agent.productUpdatePlan(id, done.id);
  assert.equal(colour.ok, false);
  assert.match(colour.problems.join(" "), /Black cannot be added from here: this product was made before the agent/);
});

/* Dan, Sacramento, 2026-12-03: the jacket's thirteen new logos were drawn on
   an AI-made garment; he added a photo of the blank and pressed Update
   product, which had nothing to add. Redo images on a product made before
   the agent draws again only what the agent drew, and never empties the
   gallery: the pictures of the logos it already sold are Dan's own. */
test("Redo images on a product made before the agent replaces only the pictures the agent drew", async () => {
  const styles = ["LPF Crest (Embroidery)", "Station 6 (Embroidery)"];
  const variant = (n, style, sku) => ({
    id: `gid://shopify/ProductVariant/${n}`,
    sku,
    price: "24.00",
    inventoryPolicy: "CONTINUE",
    selectedOptions: [{ name: "Style", value: style }, { name: "Size", value: "OSFA" }, { name: "Color", value: "Navy" }],
    image: { url: `https://cdn.test/${n}.png` }
  });
  const live = {
    ...LIVE_HAT,
    options: [{ name: "Style", values: styles }, { name: "Size", values: ["OSFA"] }, { name: "Color", values: ["Navy"] }],
    variants: [variant(1, styles[0], "NE4030-OSFA-NVY-LPF-E01"), variant(2, styles[1], "NE4030-OSFA-NVY-LPF-E06")]
  };
  const shopify = olderStore(live);
  harness({ shopify, productionFiles: [] });
  shopify.replaceProductImages = async () => assert.fail("the gallery of a product made before the agent is never emptied");
  const swaps = [];
  shopify.replaceMockupImages = async (gid, images) => {
    swaps.push({ gid, images });
    return { removed: images.length, detached: 0, added: images.length, kept: 2, title: live.title };
  };

  const first = await agent.storeProductRow("222", "10", { by: "dan" });
  const id = first.onboarding.id;
  // Nothing of the agent's on it yet: there is nothing it could make again.
  await assert.rejects(() => agent.redoProductImages(id, first.product.id, { by: "dan" }), /made before the agent, and the agent has drawn none of its pictures/);

  const withArt = await agent.addFiles(id, { files: [packetFile("files", "station-8.png", "image/png")], kind: "artwork", by: "dan" });
  const logo = withArt.packet.files.find((f) => f.name === "station-8.png");
  await agent.saveProducts(id, [{ ...first.product, otherLogos: [{ logo: logo.assetId, spot: "F", name: "Station 8 (Embroidery)" }] }], { by: "dan" });
  await agent.updateProducts(id, [first.product.id], { by: "dan", wait: true });
  const built = (await store.getOnboarding(id)).products[0];
  assert.deepEqual(built.mockups.map((m) => [m.style, m.face]), [["Station 8 (Embroidery)", "front"], ["Station 8 (Embroidery)", "back"]]);
  // Shopify as the update left it: the new Style's variant beside the two old ones.
  const now = { ...live, options: [{ name: "Style", values: [...styles, "Station 8 (Embroidery)"] }, live.options[1], live.options[2]], variants: [...live.variants, variant("added-1", "Station 8 (Embroidery)", "NE4030-OSFA-NVY-LPF-E02")] };
  shopify.productSnapshot = async () => now;
  const uploadsBefore = shopify.calls.attachMockups.length;
  const variantsBefore = shopify.calls.addVariants.length;

  const result = await agent.redoProductImages(id, built.id, { by: "dan", wait: true });
  assert.equal(result.started, true);
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.deepEqual(record.build.scope, { kind: "images", productIds: [built.id] });
  assert.equal(swaps.length, 1);
  assert.equal(swaps[0].gid, "gid://shopify/Product/10");
  assert.deepEqual(
    swaps[0].images.map((image) => [image.alt, image.variantIds]),
    [
      ["New Era Trucker LPF — Navy Station 8 (Embroidery) front", ["gid://shopify/ProductVariant/added-1"]],
      ["New Era Trucker LPF — Navy Station 8 (Embroidery) back", []]
    ],
    "only the Style the agent drew, bound to its own variant"
  );
  assert.equal(shopify.calls.attachMockups.length, uploadsBefore, "nothing is uploaded outside the swap");
  assert.equal(shopify.calls.addVariants.length, variantsBefore, "no variant is added");
  assert.equal(shopify.calls.setProduct.length, 0, "the product is never rewritten");
  const row = record.products[0];
  assert.deepEqual([row.replaceImages, row.redraw, row.buildState, row.buildError], [undefined, undefined, "created", ""]);
  assert.deepEqual(row.mockups.map((m) => [m.style, m.face]), built.mockups.map((m) => [m.style, m.face]), "the row still knows what the agent drew");
  assert.ok(row.mockups.every((m) => m.assetId && !built.mockups.some((old) => old.assetId === m.assetId)), "and holds the new pictures");
  assert.match(record.events.map((e) => e.message).join("\n"), /2 picture\(s\) the agent drew were replaced; the 2 other picture\(s\) on the product were left as they are/);

  // A swap Shopify refuses leaves the row built, with its pictures and the reason.
  shopify.replaceMockupImages = async () => {
    throw new Error("Shopify is having a moment");
  };
  await agent.redoProductImages(id, built.id, { by: "dan", wait: true });
  const failed = await store.getOnboarding(id);
  assert.equal(failed.build.state, "partial");
  assert.deepEqual([failed.products[0].buildState, failed.products[0].replaceImages, failed.products[0].redraw], ["created", undefined, undefined]);
  assert.match(failed.products[0].buildError, /having a moment/);
  assert.equal(failed.products[0].mockups.length, 2);
});

/* Dan, Sacramento, 2026-12-02: a console page open since before named Styles
   existed saved the hoodie's row with the names gone and a Style typed
   beside them. Update product then refused: every Style Shopify already had
   looked new, and its SKU was taken. */
test("a save cannot rename or add to the Styles Shopify already sells on a product made before the agent", async () => {
  const styles = ["LPF Crest (Embroidery)", "Station 6 (Embroidery)"];
  const variant = (n, style, sku) => ({
    id: `gid://shopify/ProductVariant/${n}`,
    sku,
    price: "24.00",
    inventoryPolicy: "CONTINUE",
    selectedOptions: [{ name: "Style", value: style }, { name: "Size", value: "OSFA" }, { name: "Color", value: "Navy" }],
    image: { url: `https://cdn.test/${n}.png` }
  });
  const live = {
    ...LIVE_HAT,
    options: [{ name: "Style", values: styles }, { name: "Size", values: ["OSFA"] }, { name: "Color", values: ["Navy"] }],
    variants: [variant(1, styles[0], "NE4030-OSFA-NVY-LPF-E01"), variant(2, styles[1], "NE4030-OSFA-NVY-LPF-E06")]
  };
  harness({ shopify: olderStore(live), productionFiles: [] });
  const first = await agent.storeProductRow("222", "10", { by: "dan" });
  const id = first.onboarding.id;
  const withArt = await agent.addFiles(id, { files: [packetFile("files", "station-8.png", "image/png")], kind: "artwork", by: "dan" });
  const logo = withArt.packet.files.find((f) => f.name === "station-8.png");

  // What the old page sent: no names, a Style typed as codes, the codes field retyped.
  const stale = { ...first.product, decorationCodes: "E43", styles: [{ decorationCodes: "E01" }, { decorationCodes: "E06" }, { decorationCodes: "E43" }] };
  const broken = await agent.saveProducts(id, [stale], { by: "dan" });
  assert.deepEqual(broken.products[0].styles, [{ name: styles[0], decorationCodes: "E01" }, { name: styles[1], decorationCodes: "E06" }]);
  assert.equal(broken.products[0].decorationCodes, "E01");

  // A row already saved that way is put right by its next save.
  await store.updateOnboarding(id, (r) => {
    r.products[0].styles = stale.styles;
    r.products[0].decorationCodes = "E43";
    return r;
  });
  const again = await store.getOnboarding(id);
  const saved = await agent.saveProducts(id, [{ ...again.products[0], otherLogos: [{ logo: logo.assetId, spot: "F", name: "Station 8 (Embroidery)" }] }], { by: "dan" });
  const hat = saved.products[0];
  assert.equal(hat.validation.ok, true, hat.validation.errors.join(" "));
  assert.deepEqual(hat.styles.map((s) => [s.name, s.decorationCodes]), [[styles[0], "E01"], [styles[1], "E06"], ["Station 8 (Embroidery)", "E02"]]);
  const plan = await agent.productUpdatePlan(id, hat.id);
  assert.equal(plan.ok, true, plan.problems.join(" "));
  assert.deepEqual([plan.variants, plan.newStyles], [1, ["Station 8 (Embroidery)"]]);
});

/* The survey of 2026-12-02: hats made by hand sell two logos under one
   "Style" option and nothing else — no Color, no Size; both are in the SKU.
   And Dan the same day: the new logo's code is his to choose (E43). */
test("a hat with only a Style option takes a new logo on the code typed for it", async () => {
  const styles = ["LPF Crest (Embroidery)", "Station 6 (Embroidery)"];
  const variant = (n, style, sku) => ({
    id: `gid://shopify/ProductVariant/${n}`,
    sku,
    price: "24.00",
    inventoryPolicy: "CONTINUE",
    selectedOptions: [{ name: "Style", value: style }],
    image: { url: `https://cdn.test/${n}.png` }
  });
  const live = {
    ...LIVE_HAT,
    vendor: "",
    options: [{ name: "Style", values: styles }],
    variants: [variant(1, styles[0], "NE4030-OSFA-NVY-LPF-E01"), variant(2, styles[1], "NE4030-OSFA-NVY-LPF-E06")]
  };
  const shopify = olderStore(live);
  harness({ shopify, productionFiles: [] });

  const first = await agent.storeProductRow("222", "10", { by: "dan" });
  const id = first.onboarding.id;
  const row = first.product;
  assert.equal(row.validation.ok, true, row.validation.errors.join(" "));
  assert.deepEqual([row.colors, row.colorCodes, row.sizes, row.fulfillment], [["Navy"], { navy: "NVY" }, ["OSFA"], ""]);
  assert.deepEqual(row.styles, [{ name: styles[0], decorationCodes: "E01" }, { name: styles[1], decorationCodes: "E06" }]);

  const withArt = await agent.addFiles(id, { files: [packetFile("files", "station-8.png", "image/png")], kind: "artwork", by: "dan" });
  const logo = withArt.packet.files.find((f) => f.name === "station-8.png");
  const saved = await agent.saveProducts(id, [{ ...row, otherLogos: [{ logo: logo.assetId, spot: "F", name: "Station 8 (Embroidery)", code: "E43" }] }], { by: "dan" });
  const hat = saved.products[0];
  assert.equal(hat.validation.ok, true, hat.validation.errors.join(" "));
  assert.deepEqual(hat.styles.map((s) => [s.name, s.decorationCodes]), [[styles[0], "E01"], [styles[1], "E06"], ["Station 8 (Embroidery)", "E43"]]);

  const started = await agent.updateProducts(id, [hat.id], { by: "dan", wait: true });
  assert.equal(started.started, true);
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.equal(shopify.calls.setProduct.length, 0, "the product is never rewritten");
  assert.equal(shopify.calls.addOption.length, 0, "no option is added for a colour and size it already has");
  const added = shopify.calls.addVariants[0].variants;
  assert.deepEqual(added.map((v) => [v.sku, v.price, v.optionValues]), [["NE4030-OSFA-NVY-LPF-E43", "24.00", [{ optionName: "Style", name: "Station 8 (Embroidery)" }]]]);
  const fronts = shopify.calls.attachMockups[0].images.filter((image) => image.face === "front");
  assert.deepEqual(fronts.map((image) => image.variantIds), [["gid://shopify/ProductVariant/added-1"]], "the new front is bound to the new variant");
});

test("a product whose SKUs or options the agent cannot read is refused, and leaves no row behind", async () => {
  const handBuilt = { ...LIVE_HAT, options: [{ name: "Sleeve Length", values: ["32"] }], variants: [{ ...LIVE_HAT.variants[0], selectedOptions: [{ name: "Sleeve Length", value: "32" }] }] };
  harness({ shopify: olderStore(handBuilt) });
  await assert.rejects(() => agent.storeProductRow("222", "10", { by: "dan" }), /options are Sleeve Length/);

  const oddSkus = { ...LIVE_HAT, variants: LIVE_HAT.variants.map((v, i) => ({ ...v, sku: `HAT${i}` })) };
  harness({ shopify: olderStore(oddSkus) });
  await assert.rejects(() => agent.storeProductRow("222", "10", { by: "dan" }), /SKUs \(e\.g\. HAT0\) are not STYLE-SIZE-COLOUR-LPF-DECORATIONS/);
  const record = await agent.adoptStore("222", { by: "dan" });
  assert.equal(record.products.length, 0);

  const elsewhere = { ...LIVE_HAT, collections: [{ id: "333", gid: "gid://shopify/Collection/333", title: "Another store" }] };
  harness({ shopify: olderStore(elsewhere) });
  await assert.rejects(() => agent.storeProductRow("222", "10", { by: "dan" }), /is not in the collection/);
});

test("one logo goes onto many built products as their next Style, and a row that cannot take it says why", async () => {
  const { id, ems, chest } = await builtOneLogoTee();
  const { product: hat } = await agent.saveProduct(id, "", HAT_ROW, { by: "dan" });

  // What it would do, without doing it.
  const preview = await agent.addLogosToProducts(id, { logos: [ems.assetId], spot: "F", dryRun: true, by: "dan" });
  assert.deepEqual(preview.changed, ["p1"]);
  assert.deepEqual(preview.skipped, [], "a row that is not in Shopify is not offered at all");
  assert.equal((await store.getOnboarding(id)).products[0].otherLogos.length, 0);

  const done = await agent.addLogosToProducts(id, { logos: [ems.assetId], spot: "F", productIds: ["p1", hat.id], by: "dan" });
  assert.deepEqual(done.changed, ["p1"]);
  assert.deepEqual(done.skipped.map((s) => [s.id, s.reason]), [[hat.id, "Not in Shopify yet."]]);
  const tee = done.onboarding.products[0];
  assert.deepEqual(tee.otherLogos, [{ logo: ems.assetId, spot: "F" }]);
  assert.deepEqual(tee.styles.map((s) => s.decorationCodes), ["F01/B01", "F02/B01"]);
  assert.equal(tee.updatePending, true);

  // The same logo again, or the logo the row was built with, is not a new Style.
  const repeat = await agent.addLogosToProducts(id, { logos: [ems.assetId], spot: "F", by: "dan" });
  assert.deepEqual([repeat.changed, repeat.skipped[0].reason], [[], "Already has this logo as a Style."]);
  const same = await agent.addLogosToProducts(id, { logos: [chest.assetId], spot: "F", by: "dan" });
  assert.deepEqual(same.changed, []);
  assert.match(same.skipped[0].reason, /same logo on the front as Style 1/);

  await assert.rejects(() => agent.addLogosToProducts(id, { logos: ["nope.png"], by: "dan" }), /not on this store's record/);
  await assert.rejects(() => agent.addLogosToProducts(id, { logos: [], by: "dan" }), /at least one logo/);
});

test("the router adds a logo to the store's products and starts their update in one call", async () => {
  const { deps, id, ems } = await builtOneLogoTee();
  await withServer(async (base) => {
    const post = (path, body) => fetch(`${base}/api/onboardings/${id}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const preview = await (await post("/add-logos", { logos: [ems.assetId], spot: "F", preview: true })).json();
    assert.deepEqual([preview.changed, preview.started], [["p1"], false]);

    const res = await post("/add-logos", { logos: [ems.assetId], spot: "F" });
    assert.equal(res.status, 202);
    const payload = await res.json();
    assert.deepEqual(payload.changed, ["p1"]);
    assert.deepEqual(payload.build.scope, { kind: "update", productIds: ["p1"] });
    while (agent.isBuildActive(id)) await new Promise((resolve) => setTimeout(resolve, 20));

    const plan = await (await fetch(`${base}/api/onboardings/${id}/products/p1/update-plan`)).json();
    assert.deepEqual([plan.plan.ok, plan.plan.variants], [true, 0], "everything the row has is in Shopify now");
    const none = await post("/update-products", { productIds: [] });
    assert.equal(none.status, 400);
  });
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.deepEqual(deps.shopify.calls.addVariants[0].variants.map((v) => v.sku), ["NL3600-S-NVY-VAC-F02/B01", "NL3600-M-NVY-VAC-F02/B01"]);
});

test("a logo added to built products goes on under the name typed for it, and the first logo under its own", async () => {
  const { deps, id, ems, row } = await builtOneLogoTee();
  const saved = await agent.saveProducts(id, [{ ...row, firstStyleName: "Department Crest", otherLogos: [] }], { by: "dan" });
  assert.equal(saved.products[0].updatePending, undefined, "a name with no other logo changes nothing");
  assert.equal(saved.products[0].mockups.length, 2);

  const done = await agent.addLogosToProducts(id, { logos: [ems.assetId], names: { [ems.assetId]: "EMS" }, spot: "F", by: "dan" });
  assert.deepEqual(done.changed, ["p1"]);
  const tee = done.onboarding.products[0];
  assert.deepEqual(tee.otherLogos, [{ logo: ems.assetId, spot: "F", name: "EMS" }]);
  assert.deepEqual(tee.styles.map((s) => [s.name, s.decorationCodes]), [["Department Crest", "F01/B01"], ["EMS", "F02/B01"]]);
  assert.equal(tee.mockups.length, 2, "the pictures already made are still right");

  const started = await agent.updateProducts(id, ["p1"], { by: "dan", wait: true });
  assert.equal(started.started, true);
  const record = await store.getOnboarding(id);
  assert.equal(record.build.state, "complete", record.build.error || "");
  assert.deepEqual(deps.shopify.calls.addOption.map((c) => c.option), [{ name: "Style", values: ["Department Crest"] }]);
  assert.deepEqual(deps.shopify.calls.addVariants[0].variants.map((v) => v.sku), ["NL3600-S-NVY-VAC-F02/B01", "NL3600-M-NVY-VAC-F02/B01"]);
  assert.deepEqual([...new Set(record.products[0].mockups.map((m) => m.style))].sort(), ["Department Crest", "EMS"]);

  // Renaming a Style the product now sells is not something an update does.
  const renamed = await agent.saveProducts(id, [{ ...record.products[0], otherLogos: [{ logo: ems.assetId, spot: "F", name: "Medics" }] }], { by: "dan" });
  assert.match(renamed.products[0].validation.warnings.join(" "), /Delete that draft/);
});
