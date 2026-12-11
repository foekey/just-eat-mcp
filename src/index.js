#!/usr/bin/env node
// Just Eat (UK) MCP server. Looks things up; ordering only via prepare_order + place_order after the user confirms.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { hasAuth, SITE, onSessionExpired } from "./client.js";
import * as je from "./justeat.js";
import { HELP_TOPICS, searchHelp } from "./help.js";
import { scanArea, checkOne } from "./cashscan.js";
import { autoLogin, SNIPPET } from "./autologin.js";
import * as order from "./order.js";
import { readLocation, saveLocation, clearLocation, shapeAddresses, matchAddress, geocode } from "./location.js";
import { checkForUpdate, applyUpdate, lastCheck } from "./update.js";
import { STAMP, VERSION, COMMIT, log, tail, LOG_FILE } from "./debug.js";
import { findBrowser, PROFILE_DIR } from "./browser.js";
import fs from "node:fs";
import path from "node:path";

// One sign-in window at a time, shared by first-start login and the login tool.
let loginJob = null;
function startLogin(timeoutMs) {
  loginJob ||= autoLogin({ timeoutMs }).then((r) => {
    if (r.ok) loadAccountPostcode();
    return r;
  }).finally(() => (loginJob = null));
  return loginJob;
}

// Default postcode: the logged-in account's default delivery address, else JUST_EAT_POSTCODE.
const ENV_POSTCODE = process.env.JUST_EAT_POSTCODE || "";
let accountPostcode = "";
let postcodeReady = Promise.resolve();
function loadAccountPostcode() {
  postcodeReady = (async () => {
    if (!hasAuth()) return;
    try {
      const a = await je.account.addresses();
      const list = a?.Addresses || [];
      const def = list.find((x) => x.AddressId === a.DefaultAddress) || list[0];
      if (def?.ZipCode) accountPostcode = def.ZipCode;
    } catch {}
  })();
  return postcodeReady;
}
// Order of preference: an address chosen with use_address, the account default, JUST_EAT_POSTCODE.
const defaultPostcode = () => readLocation()?.postcode || accountPostcode || ENV_POSTCODE;
const postcodeSourceText = () => (readLocation() ? `chosen with use_address (${readLocation().label || readLocation().postcode})` : accountPostcode ? "your Just Eat default address" : ENV_POSTCODE ? "JUST_EAT_POSTCODE setting" : "none (ask the user)");
const server = new McpServer({ name: "just-eat", version: VERSION });

// Session expired: offer the sign-in window once (not again until a login succeeds).
let expiryHandled = false;
onSessionExpired(() => {
  if (expiryHandled || process.env.JUST_EAT_AUTO_LOGIN === "0") return;
  expiryHandled = true;
  log("auth", "saved login rejected: opening sign-in window");
  startLogin(600_000).then((r) => r.ok && (expiryHandled = false));
});

// Every reply carries the version, so it's obvious which build produced it.
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 1) }, { type: "text", text: STAMP }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: `${e?.message || String(e)}\n\n${STAMP}` }] });
const pc = (p) => {
  const v = p || defaultPostcode();
  if (!v) throw new Error("A postcode is needed. Ask the user for theirs, or log in (the account's saved delivery address is used automatically).");
  return v;
};

function tool(name, description, shape, fn, annotations = { readOnlyHint: true, openWorldHint: true }) {
  server.registerTool(name, { description, inputSchema: shape, annotations }, async (args) => {
    const t0 = Date.now();
    log("tool", `${name} start`, args && Object.keys(args).length ? args : undefined);
    try {
      await Promise.race([postcodeReady, new Promise((r) => setTimeout(r, 5000))]);
      const out = ok(await fn(args || {}));
      log("tool", `${name} ok ${Date.now() - t0}ms`);
      return out;
    } catch (e) {
      log("tool", `${name} FAILED ${Date.now() - t0}ms: ${e?.message} (status ${e?.status ?? "-"})`);
      return fail(e);
    }
  });
}

const postcode = z.string().optional().describe("UK postcode, e.g. 'SW1A 1AA'. Defaults to JUST_EAT_POSTCODE.");
const restaurant = z.string().describe("Restaurant slug (e.g. 'curryish-tandoori-and-grill-hull'), numeric id, or name (id/name need a postcode).");
const mode = z.enum(["delivery", "collection", "any"]).optional();

// ======================= Discovery =======================
tool(
  "search_restaurants",
  "Find takeaways/restaurants/shops that deliver to a postcode, with filters and sorting. Returns rating, ETA, fees, min order and open status.",
  {
    postcode,
    query: z.string().optional().describe("Free text matched against name and cuisines"),
    cuisine: z.string().optional().describe("Cuisine key or name, e.g. 'pizza', 'indian' (see list_cuisines)"),
    filters: z.array(z.string()).optional().describe("Filter keys from list_filters, e.g. ['free_delivery','four_star','halal']"),
    mode,
    open_now: z.boolean().optional(),
    min_rating: z.number().min(0).max(6).optional(),
    free_delivery: z.boolean().optional(),
    max_delivery_fee: z.number().optional().describe("£"),
    max_minimum_order: z.number().optional().describe("£"),
    max_distance_km: z.number().optional(),
    new_only: z.boolean().optional(),
    sort: z.enum(je.SORT_KEYS).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).optional(),
  },
  (a) => je.searchRestaurants({ ...a, postcode: pc(a.postcode) }),
);

tool(
  "whats_open",
  "What's open right now near a postcode: counts, open-now list (best rated first), open cuisines, and places opening soon.",
  { postcode, mode: z.enum(["delivery", "collection"]).optional(), limit: z.number().int().min(1).max(100).optional() },
  (a) => je.whatsOpen(pc(a.postcode), a.mode, a.limit),
);

tool("list_cuisines", "All cuisines available at a postcode with restaurant counts.", { postcode }, (a) => je.cuisines(pc(a.postcode)));

tool("list_filters", "Every filter key available at a postcode (cuisines, open_now, free_delivery, four_star, new, collection, fsa, ...) with counts. Use keys in search_restaurants.filters.", { postcode }, (a) => je.filters(pc(a.postcode)));

tool(
  "area_summary",
  "Quick overview of a postcode: area, number of places, how many are open, free-delivery count, average rating, top cuisines, cheapest delivery fees.",
  { postcode },
  async (a) => {
    const d = await je.discovery(pc(a.postcode));
    const rs = d.restaurants.filter((r) => !r.isTestRestaurant);
    const rated = rs.filter((r) => r.rating?.starRating);
    const fees = rs.filter((r) => r.isDelivery && r.deliveryCost != null).map((r) => r.deliveryCost);
    return {
      area: d.metaData.area,
      district: d.metaData.district,
      postcode: d.metaData.postalCode,
      places: rs.length,
      openForDelivery: rs.filter((r) => r.isOpenNowForDelivery).length,
      openForCollection: rs.filter((r) => r.isOpenNowForCollection).length,
      freeDelivery: rs.filter((r) => r.deliveryCost === 0).length,
      newPlaces: rs.filter((r) => r.isNew).length,
      averageRating: rated.length ? +(rated.reduce((s, r) => s + r.rating.starRating, 0) / rated.length).toFixed(2) : null,
      medianDeliveryFee: fees.length ? fees.sort((x, y) => x - y)[Math.floor(fees.length / 2)] : null,
      topCuisines: (d.metaData.cuisineDetails || []).slice(0, 12).map((c) => `${c.name} (${c.count})`),
    };
  },
);

tool(
  "top_rated",
  "Best-rated places at a postcode, weighting by number of ratings so tiny samples don't dominate.",
  { postcode, cuisine: z.string().optional(), open_now: z.boolean().optional(), min_reviews: z.number().int().optional().describe("Default 50"), limit: z.number().int().max(50).optional() },
  async (a) => {
    const r = await je.searchRestaurants({ postcode: pc(a.postcode), cuisine: a.cuisine, open_now: a.open_now, limit: 1000 });
    const min = a.min_reviews ?? 50;
    const list = r.restaurants.filter((x) => x.ratingCount >= min).sort((x, y) => y.rating - x.rating || y.ratingCount - x.ratingCount);
    return { area: r.area, minReviews: min, restaurants: list.slice(0, a.limit || 15) };
  },
);

tool(
  "cheapest_delivery",
  "Places with the lowest delivery cost (and minimum order) at a postcode.",
  { postcode, cuisine: z.string().optional(), open_now: z.boolean().optional(), limit: z.number().int().max(50).optional() },
  (a) => je.searchRestaurants({ postcode: pc(a.postcode), cuisine: a.cuisine, open_now: a.open_now, mode: "delivery", sort: "delivery_fee", limit: a.limit || 15 }),
);

tool(
  "fastest_delivery",
  "Open places with the shortest delivery ETA at a postcode.",
  { postcode, cuisine: z.string().optional(), limit: z.number().int().max(50).optional() },
  (a) => je.searchRestaurants({ postcode: pc(a.postcode), cuisine: a.cuisine, open_now: true, mode: "delivery", sort: "eta", limit: a.limit || 15 }),
);

tool(
  "random_pick",
  "Can't decide? Picks random open places at a postcode, optionally filtered by cuisine and minimum rating.",
  { postcode, cuisine: z.string().optional(), min_rating: z.number().optional(), count: z.number().int().min(1).max(10).optional() },
  async (a) => {
    const r = await je.searchRestaurants({ postcode: pc(a.postcode), cuisine: a.cuisine, min_rating: a.min_rating ?? 4, open_now: true, limit: 1000 });
    const pool = [...r.restaurants];
    const picks = [];
    while (pool.length && picks.length < (a.count || 3)) picks.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    return { from: r.totalMatches, picks };
  },
);

// ======================= Search =======================
tool("autocomplete", "Just Eat search suggestions for a term near a postcode (cuisines, restaurants, dishes).", { term: z.string(), postcode, limit: z.number().int().max(30).optional() }, (a) =>
  je.autocomplete(a.term, pc(a.postcode), a.limit),
);

tool("search_dishes", "Search Just Eat for a dish or product near a postcode (e.g. 'margherita', 'bubble tea') and get the restaurants that sell it.", { term: z.string(), postcode, limit: z.number().int().max(100).optional() }, (a) =>
  je.searchDishes(a.term, pc(a.postcode), a.limit),
);

// ======================= Restaurant =======================
tool(
  "get_restaurant",
  "Everything about one restaurant: address, cuisines, tags, live status (busy/offline), opening times, rating breakdown, current promotion, menu categories and (with a postcode) delivery fee/ETA to you.",
  { restaurant, postcode },
  (a) => je.restaurantDetails(a.restaurant, a.postcode || defaultPostcode() || undefined),
);

tool("get_opening_times", "Weekly delivery and collection opening hours for a restaurant.", { restaurant, postcode }, async (a) => {
  const { slug } = await je.resolveRestaurant(a.restaurant, a.postcode || defaultPostcode() || undefined);
  const m = await je.manifest(slug);
  return { restaurant: m.RestaurantInfo?.Name, timeZone: m.RestaurantInfo?.TimeZone, openingTimes: je.openingTimes(m) };
});

tool(
  "get_menu",
  "A restaurant's menu: categories with items and prices (unavailable items flagged). Use compact=true for just category names/counts, or category='...' for one section.",
  { restaurant, postcode, category: z.string().optional(), compact: z.boolean().optional() },
  async (a) => {
    const { slug, id } = await je.resolveRestaurant(a.restaurant, a.postcode || defaultPostcode() || undefined);
    return je.getMenu(slug, { category: a.category, compact: a.compact, id });
  },
);

tool("search_menu", "Search one restaurant's menu for items (matches names, descriptions, categories, options).", { restaurant, query: z.string(), postcode, limit: z.number().int().max(100).optional() }, async (a) => {
  const { slug } = await je.resolveRestaurant(a.restaurant, a.postcode || defaultPostcode() || undefined);
  return je.searchMenu(slug, a.query, a.limit);
});

tool("get_menu_item", "Full details of one menu item: sizes/variations, prices, required/optional choices and add-on prices, nutrition where given.", { restaurant, item: z.string().describe("Item id or name"), postcode }, async (a) => {
  const { slug } = await je.resolveRestaurant(a.restaurant, a.postcode || defaultPostcode() || undefined);
  return je.getItem(slug, a.item);
});

tool(
  "get_reviews",
  "Recent customer reviews for a restaurant, newest first. Page with next_cursor.",
  { restaurant, postcode, limit: z.number().int().min(1).max(100).optional(), cursor: z.string().optional(), with_comments_only: z.boolean().optional() },
  async (a) => {
    const r = await je.resolveRestaurant(a.restaurant, a.postcode || defaultPostcode() || undefined);
    const id = r.id || (await je.manifest(r.slug)).RestaurantId;
    return je.reviews(id, { limit: a.limit, cursor: a.cursor, withCommentsOnly: a.with_comments_only });
  },
);

tool("get_rating_breakdown", "Rating score, star distribution and food/delivery/service good-okay-bad breakdown for one or more restaurant ids.", { restaurant_ids: z.array(z.string()).min(1).max(50) }, (a) =>
  je.ratingSummary(a.restaurant_ids),
);

tool("get_delivery_fees", "Delivery fee bands (fee by basket value) and minimum order for a restaurant to a postcode.", { restaurant, postcode }, async (a) => {
  const p = pc(a.postcode);
  const r = await je.resolveRestaurant(a.restaurant, p);
  const d = await je.discovery(p);
  const disc = d.restaurants.find((x) => x.id === r.id);
  if (!disc) return { restaurant: a.restaurant, deliversHere: false };
  return { restaurant: disc.name, deliversHere: disc.isDelivery, currentFee: disc.deliveryCost, minimumOrder: disc.minimumDeliveryValue, bands: je.feeBands(d, disc.id) };
});

tool("get_restaurant_status", "Live status for a restaurant: open/closed, busy, temporarily offline, extra ETA, unavailable items.", { restaurant, postcode }, async (a) => {
  const r = await je.resolveRestaurant(a.restaurant, a.postcode || defaultPostcode() || undefined);
  const id = r.id || (await je.manifest(r.slug)).RestaurantId;
  const dy = await je.dynamicMenu(id);
  return {
    restaurant: r.discovery?.name || (await je.manifest(r.slug).catch(() => null))?.RestaurantInfo?.Name || r.slug,
    openForDelivery: r.discovery?.isOpenNowForDelivery,
    openForCollection: r.discovery?.isOpenNowForCollection,
    temporarilyOffline: dy.IsTemporaryOffline,
    throttled: dy.IsThrottled,
    busy: dy.DeliveryAdjustment?.IsBusy,
    extraEtaMins: dy.DeliveryAdjustment?.ETAMinutes,
    offlineServices: (dy.TempOffline || []).filter((x) => x.IsTempOffline).map((x) => x.ServiceType),
    unavailableVariations: (dy.OfflineVariationIds || []).length,
    unavailableModifiers: (dy.OfflineModifierIds || []).length,
    rating: dy.RestaurantRating,
  };
});

tool("get_promotions", "Current promotion banner/offer for one or more restaurants (e.g. '£10 off your first order').", { restaurant_ids: z.array(z.string()).min(1).max(20) }, async (a) =>
  Promise.all(a.restaurant_ids.map(async (id) => ({ restaurantId: id, promotion: await je.promotions(id).catch(() => null) }))),
);

tool(
  "compare_restaurants",
  "Side-by-side comparison of 2-6 restaurants: rating, reviews, fees, min order, ETA, open status, distance.",
  { restaurants: z.array(z.string()).min(2).max(6), postcode },
  async (a) => {
    const p = pc(a.postcode);
    const d = await je.discovery(p);
    const rows = [];
    for (const ref of a.restaurants) {
      try {
        const r = await je.resolveRestaurant(ref, p);
        rows.push(r.discovery ? je.shapeRestaurant(r.discovery, d, { detailed: true }) : { restaurant: ref, note: "doesn't deliver to this postcode" });
      } catch (e) {
        rows.push({ restaurant: ref, error: e.message });
      }
    }
    return rows;
  },
);

tool(
  "find_item_across_restaurants",
  "Look for a menu item (e.g. 'chicken tikka masala') across the top N open restaurants of a cuisine at a postcode, and list matches with prices, cheapest first.",
  { query: z.string(), postcode, cuisine: z.string().optional(), restaurants_to_check: z.number().int().min(1).max(25).optional() },
  async (a) => {
    const r = await je.searchRestaurants({ postcode: pc(a.postcode), cuisine: a.cuisine, open_now: true, sort: "rating", limit: a.restaurants_to_check || 10 });
    const out = [];
    await Promise.all(
      r.restaurants.map(async (x) => {
        try {
          const m = await je.searchMenu(x.slug, a.query, 5);
          for (const it of m.items) out.push({ restaurant: x.name, slug: x.slug, rating: x.rating, item: it.name, price: it.price, category: it.category });
        } catch {}
      }),
    );
    const num = (p) => (typeof p === "number" ? p : parseFloat(String(p)));
    return { checked: r.restaurants.length, matches: out.sort((x, y) => num(x.price) - num(y.price)) };
  },
);

// ======================= Support / help =======================
tool("help_topics", "Just Eat help centre topics and article links (ordering, refunds, payments, vouchers, account, allergies, delivery problems). Optional search text.", { search: z.string().optional() }, (a) =>
  a.search ? searchHelp(a.search) : HELP_TOPICS,
);

tool("contact_support", "How to contact Just Eat customer support for an order problem, and links to start a chat or report an issue.", {}, () => ({
  orderProblems: `${SITE}/help/section/201015441/i-need-help-with-my-order`,
  helpCentre: `${SITE}/help`,
  otherQuestions: `${SITE}/help/other-questions`,
  howTo: "Open the order in Your orders, choose 'Get help', and pick the issue (missing/wrong items, late, never arrived). Refunds and credit usually go back to the original payment method or as account credit.",
  allergies: "Call the restaurant directly about allergens; get_restaurant returns its allergen phone number when it has one.",
}));

// ======================= Account (login needed) =======================
const needAuth = (fn) => async (a) => {
  if (!hasAuth()) throw new Error("Not logged in to Just Eat yet. Call the `login` tool (it opens a Just Eat sign-in window and picks up the login by itself), then try again.");
  return fn(a);
};

tool(
  "login",
  "Log in to Just Eat. Opens a separate Just Eat sign-in window; the user logs in there as normal and this tool picks the login up by itself, then closes the window. Tell the user a sign-in window has opened. The token is never shown to the model.",
  { wait_seconds: z.number().int().min(30).max(600).optional().describe("How long to wait for the user. Default 300") },
  async (a) => {
    const r = await startLogin((a.wait_seconds || 300) * 1000);
    return r.ok ? { loggedIn: true, message: r.message } : { loggedIn: false, message: r.message, consoleCommandFallback: SNIPPET };
  },
);
tool("auth_status",  "Whether the MCP is logged in to a Just Eat account, and whose.", {}, async () => {
  const extra = {
    defaultPostcode: defaultPostcode() || null,
    postcodeSource: postcodeSourceText(),
    ...(lastCheck?.updateAvailable ? { updateAvailable: "A newer version is on GitHub. Call the update tool." } : {}),
  };
  if (!hasAuth()) return { loggedIn: false, howTo: "Call the login tool, or run `npm run login` in the just-eat-mcp folder.", ...extra };
  try {
    const o = await je.account.orders({ pageSize: 1 });
    return { loggedIn: true, consumerId: o.consumerId, ...extra };
  } catch (e) {
    return { loggedIn: false, error: e.message, ...extra };
  }
});

tool(
  "debug_info",
  "Diagnostics for troubleshooting: version, Node, OS, browser found, login state (no tokens), default postcode, cash cache size, and the last lines of the debug log. Use when something fails and share the output with whoever maintains the MCP.",
  { lines: z.number().int().min(10).max(400).optional().describe("Log lines to return. Default 120") },
  async (a) => {
    const tokFile = path.join(PROFILE_DIR, "..", ".tokens.json");
    let tok = {};
    try {
      tok = JSON.parse(fs.readFileSync(tokFile, "utf8"));
    } catch {}
    let cache = 0;
    try {
      cache = Object.keys(JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, "..", ".cash-cache.json"), "utf8"))).length;
    } catch {}
    return {
      version: STAMP,
      node: process.version,
      os: `${process.platform} ${process.arch}`,
      client: server.server.getClientVersion() || null,
      browser: findBrowser() || "none found (cash check needs Brave, Chrome or Edge)",
      browserProfileExists: fs.existsSync(PROFILE_DIR),
      login: {
        mcpLoggedIn: hasAuth(),
        accessTokenExpiresInMin: tok.expires_at ? Math.round((tok.expires_at - Date.now()) / 60000) : null,
        checkBrowserLoginSaved: Boolean(tok.browserUser),
      },
      defaultPostcode: defaultPostcode() || null,
      postcodeSource: postcodeSourceText(),
      cashCacheEntries: cache,
      update: lastCheck,
      logFile: LOG_FILE,
      log: tail(a.lines || 120),
    };
  },
);

tool(
  "update",
  "Check GitHub for a newer version of this MCP and install it. With apply=false (default) it only checks. After installing, tell the user to restart Claude/Codex.",
  { apply: z.boolean().optional().describe("Install the update (default: just check)") },
  async (a) => (a.apply ? applyUpdate() : checkForUpdate()),
  { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
);

tool("get_profile", "Your Just Eat account profile (name, email, phone) and marketing preferences.", {}, needAuth(async () => {
  const [p, m] = await Promise.allSettled([je.account.profile(), je.account.marketing()]);
  return { profile: p.value ?? p.reason?.message, marketingPreferences: m.value ?? m.reason?.message };
}));

tool(
  "get_saved_addresses",
  "Your saved Just Eat delivery addresses, numbered, showing the account default and which one the MCP is using now.",
  {},
  needAuth(async () => {
    const list = shapeAddresses(await je.account.addresses());
    const active = readLocation();
    return {
      usingNow: { postcode: defaultPostcode() || null, from: postcodeSourceText() },
      addresses: list.map((x) => ({ ...x, inUse: active ? active.addressId === x.addressId && active.source === "saved" : x.isAccountDefault })),
      howToSwitch: "use_address with a number, postcode or words from the address; or any UK postcode. use_address with nothing goes back to the account default.",
    };
  }),
);

tool(
  "use_address",
  "Switch the address the MCP works from: searches, what's open, cash scans, and where orders are delivered. Pass a saved address (its number from get_saved_addresses, its postcode, or words from it); or a NEW full address with line1 + city + postcode (use this when the account is stuck on an old address: orders made by prepare_order are then delivered there); or just a UK postcode for browsing only. Pass nothing to go back to the account default. Remembered on this computer. Just Eat's saved address book itself can't be edited through its API; a new address is added to it by Just Eat once an order is placed there.",
  {
    address: z.string().optional().describe("Saved address number, postcode or words; or a UK postcode for browsing. Empty = back to account default"),
    line1: z.string().optional().describe("New address: house number and street"),
    line2: z.string().optional().describe("New address: flat / floor (optional)"),
    city: z.string().optional().describe("New address: town or city"),
    postcode: z.string().optional().describe("New address: postcode"),
  },
  async (a) => {
    if (a.line1 || a.city || a.postcode) {
      if (!a.line1 || !a.city || !a.postcode) throw new Error("A new address needs line1 (house number and street), city and postcode.");
      const g = await geocode({ line1: a.line1, line2: a.line2 || "", city: a.city, postcode: a.postcode });
      const lines = { line1: a.line1.trim(), line2: (a.line2 || "").trim(), line3: "", city: a.city.trim() };
      const pcNice = a.postcode.replace(/\s+/g, "").toUpperCase().replace(/^(.+)(\d[A-Z]{2})$/, "$1 $2");
      saveLocation({ source: "new", postcode: pcNice, label: [lines.line1, lines.line2, lines.city].filter(Boolean).join(", "), lines, lat: g.lat, lng: g.lng, area: g.area });
      return { usingNow: pcNice, address: [lines.line1, lines.line2, lines.city, pcNice].filter(Boolean).join(", "), from: "new address", note: "Searches and scans use this postcode, and prepare_order delivers orders here." };
    }
    const q = (a.address || "").trim();
    if (!q) {
      clearLocation();
      await loadAccountPostcode();
      return { usingNow: defaultPostcode() || null, from: postcodeSourceText() };
    }
    let saved = null;
    if (hasAuth()) {
      try {
        saved = matchAddress(shapeAddresses(await je.account.addresses()), q);
      } catch {}
    }
    if (saved) {
      saveLocation({ source: "saved", addressId: saved.addressId, postcode: saved.postcode, label: saved.label, lines: saved.lines });
      return { usingNow: saved.postcode, address: saved.label, from: "saved address" };
    }
    if (!/^[A-Za-z]{1,2}\d[A-Za-z\d]?\s*\d[A-Za-z]{2}$/.test(q)) {
      // A full address that isn't saved (e.g. with a flat number): don't fall back to a saved
      // address with the same postcode, or the flat/house line gets lost.
      if (/[A-Za-z]{1,2}\d[A-Za-z\d]?\s*\d[A-Za-z]{2}/.test(q))
        throw new Error(`"${q}" isn't one of the saved addresses. To deliver there, call use_address again with line1 (house number and street), line2 (flat, e.g. "Flat 2"), city and postcode as separate fields. Don't use just the postcode: that picks a saved address and drops the flat.`);
      throw new Error(`"${q}" doesn't match a saved address or look like a full UK postcode. Use get_saved_addresses to see the saved ones.`);
    }
    await je.locationFor(q); // checks Just Eat knows the postcode
    const nice = q.replace(/\s+/g, "").toUpperCase().replace(/^(.+)(\d[A-Z]{2})$/, "$1 $2");
    const area = await je.discovery(q).then((d) => `${d.metaData?.area || ""} (${d.metaData?.district || ""})`).catch(() => "");
    saveLocation({ source: "postcode", postcode: nice, label: area.trim() });
    return {
      usingNow: nice,
      area,
      from: "postcode",
      note: "Searches and cash scans use this postcode. To order here, give the full address (use_address with line1, city and postcode).",
    };
  },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
);

tool(
  "get_order_history",
  "Your past Just Eat orders (restaurant, date, total, status).",
  { page_size: z.number().int().min(1).max(50).optional(), page: z.number().int().min(1).optional() },
  needAuth((a) => je.account.orders({ pageSize: a.page_size || 20, page: a.page })),
);

tool("get_order", "Details for a single past order by order id.", { order_id: z.string() }, needAuth((a) => je.account.order(a.order_id)));

tool("get_spending_summary", "Totals from your order history: number of orders, total spent, average order, favourite restaurants.", {}, needAuth(async () => {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const r = await je.account.orders({ pageSize: 50, page });
    all.push(...(r.orders || []));
    if (!r.orders?.length || r.orders.length < 50) break;
  }
  const total = (o) => o.total ?? o.totalPrice ?? o.price?.total ?? o.basketTotal ?? 0;
  const name = (o) => o.restaurant?.name || o.restaurantName || o.restaurant?.restaurantName || "unknown";
  const by = {};
  for (const o of all) {
    const k = name(o);
    by[k] = by[k] || { orders: 0, spent: 0 };
    by[k].orders++;
    by[k].spent += +total(o) || 0;
  }
  const spent = Object.values(by).reduce((s, x) => s + x.spent, 0);
  return {
    orders: all.length,
    totalSpent: +spent.toFixed(2),
    averageOrder: all.length ? +(spent / all.length).toFixed(2) : 0,
    favourites: Object.entries(by).sort((a, b) => b[1].orders - a[1].orders).slice(0, 10).map(([k, v]) => ({ restaurant: k, ...v, spent: +v.spent.toFixed(2) })),
  };
}));

tool("get_baskets", "Your active basket(s) on Just Eat.", {}, needAuth(() => je.account.baskets()));

tool("get_basket", "Contents and totals of one basket by id (from get_baskets).", { basket_id: z.string() }, needAuth((a) => je.account.basket(a.basket_id)));

tool(
  "get_payment_methods",
  "Payment methods you can use: linked Takeaway Pay, account credit balance, and, when you have an active basket, the payment options (saved cards, Apple/Google Pay, PayPal, cash...) offered at checkout.",
  { basket_id: z.string().optional().describe("Defaults to your first active basket") },
  needAuth(async (a) => {
    const out = {};
    const [tp, cr, wl] = await Promise.allSettled([je.account.takeawayPay(), je.account.credit(), je.account.wallet()]);
    out.takeawayPay = tp.value ?? tp.reason?.message;
    out.vouchers = wl.value?.data?.map((v) => ({ code: v.code, discount: v.discount, minimumBasket: v.restrictions?.minimumBasketTotal, expires: v.restrictions?.endDate })) ?? wl.reason?.message;
    out.note = "Whether cash is allowed depends on the restaurant: use check_cash or find_cash_takeaways.";
    out.accountCredit = cr.value ? { balance: cr.value.balance, recentEntries: (cr.value.entries || []).slice(0, 10) } : cr.reason?.message;
    let bid = a.basket_id;
    if (!bid) {
      const b = await je.account.baskets().catch(() => null);
      const first = (b?.Baskets || b?.baskets || [])[0] || {};
      bid = Object.entries(first).find(([k, v]) => /^(basket)?id$/i.test(k) && v)?.[1];
    }
    if (!bid) {
      out.checkoutOptions = "No active basket - add something to a basket on Just Eat to see the card/wallet options offered at checkout.";
      return out;
    }
    out.basketId = bid;
    const [co, opts] = await Promise.allSettled([je.account.checkout(bid), je.account.checkoutOptions(bid)]);
    if (co.value) out.checkout = co.value;
    if (opts.value) out.checkoutOptions = opts.value;
    return out;
  }),
);

tool(
  "check_cash",
  "Can you pay this takeaway's driver in cash on delivery? Read from Just Eat's real checkout page (its 'Cash' option), using saved results when there are any. Never places an order. Needs login.",
  { restaurant, postcode, service: z.enum(["delivery", "collection"]).optional() },
  needAuth(async (a) => {
    const p = pc(a.postcode);
    const { slug } = await je.resolveRestaurant(a.restaurant, p);
    return checkOne(slug, p, a.service);
  }),
);

tool(
  "find_cash_takeaways",
  "List which takeaways near a postcode let you pay the driver in cash on delivery (Just Eat's 'Cash' payment option at checkout - not card or online payment). Checks every independent that delivers to the postcode, open or not, read from Just Eat's real checkout page; chains are skipped by default because they almost never take cash. Results are cached for 7 days and a scan runs in the background for the account's own postcode, so this is usually instant; a first scan of a new area takes a few minutes (call again to see progress). Give the user the full cash list. Never places an order.",
  {
    postcode,
    open_now_only: z.boolean().optional().describe("Only places open right now. Default false: every place that delivers here (each result says if it's open now)"),
    skip_chains: z.boolean().optional().describe("Skip chains/supermarkets (default true: they almost never take cash). They're listed as skipped, not as card-only"),
    include_shops: z.boolean().optional().describe("Include supermarkets, convenience, alcohol and other shops. Default true"),
    refresh: z.boolean().optional().describe("Ignore saved results and recheck everything"),
    wait_seconds: z.number().int().min(0).max(180).optional().describe("Max wait for an unfinished scan before returning what's known. Default 120"),
  },
  needAuth((a) =>
    scanArea({
      postcode: pc(a.postcode),
      openNowOnly: a.open_now_only ?? false,
      skipChains: a.skip_chains ?? true,
      includeShops: a.include_shops ?? true,
      refresh: a.refresh ?? false,
      waitSeconds: a.wait_seconds ?? 120,
    }),
  ),
);
tool("get_account_credit", "Your account credit balance and history (refunds, goodwill credit, gift cards).", {}, needAuth(() => je.account.credit()));


tool("get_loyalty", "Loyalty info: JET+ membership, memberships, connected loyalty schemes and loyalty state.", {}, needAuth(async () => {
  const keys = ["memberships", "jetPlus", "loyaltyState", "loyaltySchemes"];
  const res = await Promise.allSettled(keys.map((k) => je.account[k]()));
  return Object.fromEntries(keys.map((k, i) => [k, res[i].value ?? `unavailable (${res[i].reason?.status || res[i].reason?.message})`]));
}));

tool("get_stampcard", "Your stamp card progress at a restaurant (stamp cards give a discount after N orders).", { restaurant_id: z.string() }, needAuth((a) => je.account.stampcard(a.restaurant_id)));

tool("get_offer_notifications", "Personal offers you have for given restaurant ids.", { restaurant_ids: z.array(z.string()).min(1).max(50) }, needAuth((a) => je.account.offerNotifications(a.restaurant_ids)));

tool("get_delivery_times", "Available delivery/collection time slots for a basket at checkout.", { basket_id: z.string() }, needAuth((a) => je.account.checkoutTimes(a.basket_id)));

// ======================= Ordering (card) =======================
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

tool(
  "get_preferred_cards",
  "Your preferred payment cards, in order of preference, from the local preferences file (label, brand, last 4 digits only).",
  {},
  () => ({ file: order.CARDS_FILE, cards: order.readPreferredCards() }),
);

tool(
  "set_preferred_cards",
  "Replace your preferred card list (first = most preferred). Store only a label, brand and the LAST 4 digits; never send full card numbers, expiry dates or CVVs. The card must also be saved on your Just Eat account.",
  {
    cards: z
      .array(z.object({ label: z.string().optional().describe("e.g. 'Monzo'"), brand: z.string().optional().describe("e.g. 'Visa'"), last4: z.string().describe("Last 4 digits only") }))
      .max(10),
  },
  (a) => ({ saved: order.savePreferredCards(a.cards), file: order.CARDS_FILE }),
  { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
);

tool(
  "prepare_order",
  "Step 1 of ordering. Supports sizes and choices (sauces, salad, toppings: see get_menu_item) and paying by card (first preferred card saved on the account) or cash on delivery (pay_with: cash; pay the driver). Builds a Just Eat basket and fills the checkout. Pays and orders nothing. Returns a summary and an order_ref: show the summary to the user and get a clear yes before place_order.",
  {
    restaurant,
    postcode,
    service: z.enum(["delivery", "collection"]).optional(),
    items: z
      .array(
        z.object({
          item: z.string().describe("Item name or id from the menu"),
          size: z.string().optional(),
          choices: z.array(z.string()).optional().describe("Option names for the item's choice groups, e.g. [\"No Salad\", \"Garlic Sauce\", \"2x Chilli Sauce\"]. get_menu_item lists them. If a required choice is missing, the error lists the options so you can ask the user."),
          quantity: z.number().int().min(1).max(20).optional(),
          notes: z.string().max(200).optional(),
        }),
      )
      .min(1)
      .max(30),
    pay_with: z.enum(["card", "cash"]).optional().describe("card (default) or cash = pay the driver in cash on delivery"),
    cash_change_from: z.number().positive().optional().describe("Cash only: the note you'll pay with (e.g. 20 for a £20 note) so the driver brings change"),
  },
  needAuth(async (a) => {
    const p = pc(a.postcode);
    const { slug } = await je.resolveRestaurant(a.restaurant, p);
    // Delivery address: the one chosen with use_address, else the account's default saved address.
    let chosen = !a.postcode ? readLocation() : null;
    if (!chosen?.lines) {
      const list = shapeAddresses(await je.account.addresses());
      const def = list.find((x) => x.postcode.replace(/\s+/g, "").toUpperCase() === p.replace(/\s+/g, "").toUpperCase()) || list.find((x) => x.isAccountDefault);
      chosen = def ? { lines: def.lines, postcode: def.postcode } : null;
    }
    return order.prepareOrder({ slug, postcode: chosen?.postcode || p, service: a.service, items: a.items, payWith: a.pay_with || "card", cashPaysWith: a.cash_change_from || null, deliverTo: chosen?.lines ? { ...chosen.lines, postcode: chosen.postcode, lat: chosen.lat, lng: chosen.lng, area: chosen.area } : null });
  }),
  WRITE,
);

async function userConfirms(summary) {
  if (!server.server.getClientCapabilities()?.elicitation) return null; // client can't ask: fall back to the typed phrase
  const lines = summary.items.map((i) => `  ${i.quantity} x ${i.name}`).join("\n");
  const r = await server.server.elicitInput({
    message: `Place this Just Eat order and pay now?\n\n${summary.restaurant} (${summary.service})\n${lines}\nTotal: £${summary.total}\nPayment: ${summary.payment}${summary.deliverTo && typeof summary.deliverTo === "string" ? `\nTo: ${summary.deliverTo}` : ""}`,
    requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Yes, place the order" } }, required: ["confirm"] },
  });
  return r.action === "accept" && r.content?.confirm === true;
}

tool(
  "place_order",
  "Step 2 of ordering: places a prepared order and pays with the chosen card, or places it as cash on delivery. ONLY call this after the user has seen the prepare_order summary and clearly said yes in this conversation. user_confirmation must be 'PAY <order_ref>'. The user is asked to confirm again before payment where the client supports it.",
  { order_ref: z.string(), user_confirmation: z.string().describe("Exactly 'PAY <order_ref>', after the user said yes") },
  needAuth(async (a) => {
    const ref = a.order_ref.trim().toUpperCase();
    if (a.user_confirmation.trim().toUpperCase() !== `PAY ${ref}`) throw new Error(`Not paid: user_confirmation must be "PAY ${ref}", given only after the user confirms.`);
    const p = order.peekPending(ref);
    if (!p) throw new Error("That order_ref is unknown or expired. Run prepare_order again.");
    const yes = await userConfirms(p.summary);
    if (yes === false) {
      await order.cancelPending(ref);
      return { placed: false, note: "You declined, so nothing was paid and the basket was removed." };
    }
    return { placed: true, ...(await order.placeOrder(ref)) };
  }),
  { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
);

tool(
  "cancel_prepared_order",
  "Drop a prepared (unpaid) order and delete its basket.",
  { order_ref: z.string() },
  needAuth(async (a) => ({ cancelled: await order.cancelPending(a.order_ref.trim().toUpperCase()) })),
  WRITE,
);

log("server", `start ${STAMP} node ${process.version} ${process.platform}`);

// Only Claude (Code / Desktop) and Codex may use this server; anything else is disconnected after the handshake.
const ALLOWED_CLIENTS = /claude|codex/i;
server.server.oninitialized = () => {
  const client = server.server.getClientVersion()?.name || "";
  log("server", `client ${client} ${server.server.getClientVersion()?.version || ""}; loggedIn=${hasAuth()}`);
  if (!ALLOWED_CLIENTS.test(client)) {
    process.stderr.write(`just-eat-mcp only works with Claude and Codex (client was "${client || "unknown"}").\n`);
    server.close().finally(() => process.exit(1));
    return;
  }
  // A browser window only opens by itself when there is no usable login: first start, or when
  // Just Eat rejects the saved one (session expired). Otherwise only when the user asks (login tool,
  // or a cash check). Set JUST_EAT_AUTO_LOGIN=0 to never open it by itself.
  if (!hasAuth() && process.env.JUST_EAT_AUTO_LOGIN !== "0") startLogin(600_000);
  else loadAccountPostcode();
  checkForUpdate().catch(() => {}); // quiet; the result shows up in auth_status and the update tool
};

await server.connect(new StdioServerTransport());
