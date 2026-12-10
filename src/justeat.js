// Just Eat data access + shaping. Everything returns plain, compact JSON for the model.
import { API, REST, MENU_CDN, SITE, TENANT, request, JustEatError } from "./client.js";

const MIN = 60_000;
export const normPostcode = (pc) => String(pc).replace(/\s+/g, "").toUpperCase();
const pounds = (pence) => (pence == null ? null : Math.round(pence) / 100);

// ---------------- discovery (restaurants near a postcode) ----------------
export async function discovery(postcode) {
  return request(`${API}/discovery/${TENANT}/restaurants/enriched/bypostcode/${encodeURIComponent(normPostcode(postcode))}`, {
    cacheMs: 2 * MIN,
  });
}

export async function locationFor(postcode) {
  const d = await discovery(postcode);
  const [lng, lat] = d.metaData?.location?.coordinates || [];
  return { lat, lng, area: d.metaData?.area, district: d.metaData?.district, postcode: d.metaData?.postalCode };
}

export function feeBands(d, id) {
  const f = d.deliveryFees?.restaurants?.[id];
  if (!f) return null;
  return {
    minimumOrder: pounds(f.minimumOrderValue),
    bands: (f.bands || []).map((b) => ({ fromOrderValue: pounds(b.minimumAmount), fee: pounds(b.fee) })),
  };
}

export function shapeRestaurant(r, d, { detailed = false } = {}) {
  const a = r.availability || {};
  const out = {
    id: r.id,
    name: r.name,
    slug: r.uniqueName,
    cuisines: (r.cuisines || []).map((c) => c.name),
    rating: r.rating?.starRating ?? null,
    ratingCount: r.rating?.count ?? 0,
    distanceKm: r.driveDistanceMeters != null ? +(r.driveDistanceMeters / 1000).toFixed(2) : null,
    openForDelivery: !!r.isOpenNowForDelivery,
    openForCollection: !!r.isOpenNowForCollection,
    canPreorder: !!r.isOpenNowForPreorder,
    temporarilyOffline: !!r.isTemporarilyOffline,
    deliveryEtaMins: r.deliveryEtaMinutes ? `${r.deliveryEtaMinutes.rangeLower}-${r.deliveryEtaMinutes.rangeUpper}` : null,
    deliveryFee: r.deliveryCost ?? null,
    minimumOrder: r.minimumDeliveryValue ?? null,
    offersDelivery: !!r.isDelivery,
    offersCollection: !!r.isCollection,
    isNew: !!r.isNew,
    deals: (r.deals || []).map((x) => x.description || x.offerType || x),
    url: `${SITE}/restaurants-${r.uniqueName}/menu`,
  };
  if (!out.openForDelivery && a.delivery?.nextAvailability?.from) out.nextDeliveryOpen = a.delivery.nextAvailability.from;
  if (!out.openForCollection && a.collection?.nextAvailability?.from) out.nextCollectionOpen = a.collection.nextAvailability.from;
  if (detailed) {
    out.address = r.address ? `${r.address.firstLine.replace(/\n/g, ", ")}, ${r.address.postalCode}` : null;
    out.collectionEtaMins = a.collection?.etaMinutes?.approximate ?? null;
    out.isPremier = !!r.isPremier;
    out.logo = r.logoUrl;
    out.deliveryFeeBands = d ? feeBands(d, r.id) : undefined;
  }
  return out;
}

const SORTS = {
  default: null,
  rating: (a, b) => (b.rating ?? 0) - (a.rating ?? 0) || b.ratingCount - a.ratingCount,
  reviews: (a, b) => b.ratingCount - a.ratingCount,
  distance: (a, b) => (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9),
  delivery_fee: (a, b) => (a.deliveryFee ?? 1e9) - (b.deliveryFee ?? 1e9),
  minimum_order: (a, b) => (a.minimumOrder ?? 1e9) - (b.minimumOrder ?? 1e9),
  eta: (a, b) => parseInt(a.deliveryEtaMins ?? "999") - parseInt(b.deliveryEtaMins ?? "999"),
  name: (a, b) => a.name.localeCompare(b.name),
};
export const SORT_KEYS = Object.keys(SORTS);

export async function searchRestaurants(o) {
  const d = await discovery(o.postcode);
  let list = d.restaurants.filter((r) => !r.isTestRestaurant);
  const lc = (s) => String(s || "").toLowerCase();
  if (o.query) {
    const q = lc(o.query);
    list = list.filter((r) => lc(r.name).includes(q) || r.cuisines.some((c) => lc(c.name).includes(q) || c.uniqueName.includes(q)));
  }
  if (o.cuisine) {
    const c = lc(o.cuisine).replace(/\s+/g, "-");
    list = list.filter((r) => r.cuisines.some((x) => x.uniqueName === c || lc(x.name) === lc(o.cuisine)));
  }
  for (const f of o.filters || []) {
    const ids = new Set(d.filters?.[f]?.restaurantIds || []);
    list = list.filter((r) => ids.has(r.id));
  }
  if (o.mode === "delivery") list = list.filter((r) => r.isDelivery);
  if (o.mode === "collection") list = list.filter((r) => r.isCollection);
  if (o.open_now) list = list.filter((r) => (o.mode === "collection" ? r.isOpenNowForCollection : r.isOpenNowForDelivery || (o.mode !== "delivery" && r.isOpenNowForCollection)));
  if (o.min_rating != null) list = list.filter((r) => (r.rating?.starRating ?? 0) >= o.min_rating);
  if (o.free_delivery) list = list.filter((r) => r.deliveryCost === 0);
  if (o.max_delivery_fee != null) list = list.filter((r) => r.deliveryCost != null && r.deliveryCost <= o.max_delivery_fee);
  if (o.max_minimum_order != null) list = list.filter((r) => (r.minimumDeliveryValue ?? 0) <= o.max_minimum_order);
  if (o.max_distance_km != null) list = list.filter((r) => (r.driveDistanceMeters ?? 1e9) / 1000 <= o.max_distance_km);
  if (o.new_only) list = list.filter((r) => r.isNew);

  let shaped = list.map((r) => shapeRestaurant(r, d));
  const sort = SORTS[o.sort || "default"];
  if (sort) shaped.sort(sort);
  const total = shaped.length;
  const offset = o.offset || 0;
  shaped = shaped.slice(offset, offset + (o.limit || 20));
  return { area: `${d.metaData.area} (${d.metaData.district})`, totalMatches: total, offset, returned: shaped.length, restaurants: shaped };
}

export async function whatsOpen(postcode, mode = "delivery", limit = 30) {
  const d = await discovery(postcode);
  const rs = d.restaurants.filter((r) => !r.isTestRestaurant);
  const open = rs.filter((r) => (mode === "collection" ? r.isOpenNowForCollection : r.isOpenNowForDelivery));
  const preorder = rs.filter((r) => !open.includes(r) && r.isOpenNowForPreorder);
  const closed = rs.filter((r) => !open.includes(r) && !preorder.includes(r));
  const nextKey = mode === "collection" ? "collection" : "delivery";
  const opensSoon = closed
    .map((r) => ({ r, at: r.availability?.[nextKey]?.nextAvailability?.from }))
    .filter((x) => x.at)
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(0, 15)
    .map(({ r, at }) => ({ name: r.name, slug: r.uniqueName, opensAt: at, cuisines: r.cuisines.map((c) => c.name) }));
  const byCuisine = {};
  for (const r of open) for (const c of r.cuisines) byCuisine[c.name] = (byCuisine[c.name] || 0) + 1;
  return {
    area: `${d.metaData.area} (${d.metaData.district})`,
    mode,
    counts: { total: rs.length, openNow: open.length, preorderOnly: preorder.length, closed: closed.length },
    openCuisineCounts: Object.fromEntries(Object.entries(byCuisine).sort((a, b) => b[1] - a[1]).slice(0, 25)),
    openNow: open.map((r) => shapeRestaurant(r, d)).sort(SORTS.rating).slice(0, limit),
    opensSoon,
  };
}

export async function cuisines(postcode) {
  const d = await discovery(postcode);
  return {
    area: `${d.metaData.area} (${d.metaData.district})`,
    cuisines: (d.metaData.cuisineDetails || []).map((c) => ({ name: c.name, key: c.uniqueName, restaurants: c.count })),
  };
}

export async function filters(postcode) {
  const d = await discovery(postcode);
  const out = {};
  for (const [k, v] of Object.entries(d.filters || {})) {
    if (!v.restaurantIds?.length) continue;
    if (/^-|offer|seq\d|prg_/.test(k)) continue; // internal campaign buckets
    (out[v.group || "general"] ||= []).push({ key: k, label: v.displayName || k, restaurants: v.restaurantIds.length });
  }
  return out;
}

// Resolve id / slug / name to a discovery record (needs a postcode for ids & names).
export async function resolveRestaurant(ref, postcode) {
  const s = String(ref).trim();
  const lc = s.toLowerCase();
  const slugish = /^[A-Za-z0-9-]+$/.test(s) && s.includes("-");
  // Menu CDN files are keyed by the lower-cased slug.
  const hit = (r, d) => ({ id: r.id, slug: r.uniqueName.toLowerCase(), discovery: r, d });
  if (postcode) {
    const d = await discovery(postcode);
    const r =
      d.restaurants.find((x) => x.id === s || x.uniqueName.toLowerCase() === lc) ||
      d.restaurants.find((x) => x.name.toLowerCase() === lc) ||
      d.restaurants.find((x) => x.name.toLowerCase().includes(lc));
    if (r) return hit(r, d);
  }
  if (slugish) {
    try {
      const d = await request(`${API}/discovery/${TENANT}/restaurants/enriched/byslug/${lc}`, { cacheMs: 5 * MIN });
      const r = d.restaurants?.find((x) => x.uniqueName.toLowerCase() === lc);
      return r ? hit(r, d) : { slug: lc };
    } catch {
      return { slug: lc };
    }
  }
  throw new JustEatError(
    `Couldn't find restaurant "${s}". Pass its slug (e.g. "curryish-tandoori-and-grill-hull"), or include a postcode so I can look it up by id or name.`,
    404,
  );
}

// ---------------- menu (public CDN) ----------------
export async function manifest(slug) {
  return request(`${MENU_CDN}/${slug}_${TENANT}_manifest.json`, { cacheMs: 10 * MIN });
}
async function menuItems(slug) {
  return request(`${MENU_CDN}/${slug}_${TENANT}_items.json`, { cacheMs: 10 * MIN });
}
async function itemDetails(slug) {
  return request(`${MENU_CDN}/${slug}_${TENANT}_itemDetails.json`, { cacheMs: 10 * MIN });
}
export async function dynamicMenu(id) {
  return request(`${API}/restaurant/${TENANT}/${id}/menu/dynamic`, { cacheMs: MIN });
}

function priceOf(item) {
  const ps = (item.Variations || []).map((v) => v.BasePrice).filter((p) => p != null);
  if (!ps.length) return null;
  const lo = Math.min(...ps), hi = Math.max(...ps);
  return lo === hi ? lo : `${lo}-${hi}`;
}

function shapeItem(it, offline, { full = false } = {}) {
  const o = {
    id: it.Id,
    name: it.Name,
    price: priceOf(it),
    description: it.Description || undefined,
    labels: it.Labels?.length ? it.Labels : undefined,
  };
  const vars = it.Variations || [];
  if (vars.length > 1 || full) o.options = vars.map((v) => ({ id: v.Id, name: v.Name || "Regular", price: v.BasePrice, ...(v.DealOnly ? { dealOnly: true } : {}) }));
  if (offline && vars.length && vars.every((v) => offline.has(v.Id))) o.unavailable = true;
  return o;
}

export async function getMenu(slug, { category, compact = false, id } = {}) {
  const [m, it] = await Promise.all([manifest(slug), menuItems(slug)]);
  let offline = null;
  const rid = id || m.RestaurantId;
  try {
    offline = new Set((await dynamicMenu(rid)).OfflineVariationIds || []);
  } catch {}
  const items = new Map(it.Items.map((x) => [x.Id, x]));
  const menu = m.Menus?.[0];
  let cats = menu?.Categories || [];
  if (category) {
    const c = category.toLowerCase();
    cats = cats.filter((x) => x.Name.toLowerCase().includes(c));
  }
  return {
    restaurant: m.RestaurantInfo?.Name,
    restaurantId: m.RestaurantId,
    menus: (m.Menus || []).map((x) => ({ serviceTypes: x.ServiceTypes, categories: x.Categories.length })),
    categories: cats.map((c) =>
      compact
        ? { name: c.Name, items: c.ItemIds.length, preview: c.Preview }
        : {
            name: c.Name,
            description: c.Description || undefined,
            items: c.ItemIds.map((iid) => items.get(iid)).filter(Boolean).map((x) => shapeItem(x, offline)),
          },
    ),
  };
}

export async function searchMenu(slug, query, limit = 25) {
  const [m, it] = await Promise.all([manifest(slug), menuItems(slug)]);
  const q = query.toLowerCase().split(/\s+/).filter(Boolean);
  const catOf = new Map();
  for (const c of m.Menus?.[0]?.Categories || []) for (const i of c.ItemIds) if (!catOf.has(i)) catOf.set(i, c.Name);
  const hits = it.Items.filter((x) => {
    const hay = `${x.Name} ${x.Description || ""} ${catOf.get(x.Id) || ""} ${(x.Variations || []).map((v) => v.Name).join(" ")}`.toLowerCase();
    return q.every((w) => hay.includes(w));
  });
  return {
    restaurant: m.RestaurantInfo?.Name,
    query,
    matches: hits.length,
    items: hits.slice(0, limit).map((x) => ({ ...shapeItem(x), category: catOf.get(x.Id) })),
  };
}

export async function getItem(slug, ref) {
  const [it, det] = await Promise.all([menuItems(slug), itemDetails(slug)]);
  const lc = ref.toLowerCase();
  const item = it.Items.find((x) => x.Id === ref) || it.Items.find((x) => x.Name.toLowerCase() === lc) || it.Items.find((x) => x.Name.toLowerCase().includes(lc));
  if (!item) throw new JustEatError(`No menu item matching "${ref}"`, 404);
  const groups = new Map((det.ModifierGroups || []).map((g) => [g.Id, g]));
  const sets = new Map((det.ModifierSets || []).map((s) => [s.Id, s]));
  const deals = new Map((det.DealGroups || []).map((g) => [g.Id, g]));
  const mod = (id) => {
    const s = sets.get(id);
    if (!s) return { id };
    const m = s.Modifier || s;
    return { name: m.Name, price: m.AdditionPrice ?? m.Price ?? 0, ...(m.DefaultChoices ? { default: true } : {}) };
  };
  return {
    id: item.Id,
    name: item.Name,
    description: item.Description,
    labels: item.Labels,
    image: item.ImageSources?.[0]?.Path?.replace("{transformations}", "w_400"),
    variations: (item.Variations || []).map((v) => ({
      id: v.Id,
      name: v.Name || "Regular",
      price: v.BasePrice,
      dealOnly: v.DealOnly || undefined,
      servings: v.NumberOfServings?.ServingsDisplay || undefined,
      nutrition: v.NutritionalInfo || undefined,
      choices: (v.ModifierGroupsIds || []).map((gid) => {
        const g = groups.get(gid);
        return g ? { group: g.Name, min: g.MinChoices, max: g.MaxChoices, options: (g.Modifiers || []).map(mod) } : { group: gid };
      }),
      dealGroups: (v.DealGroupsIds || []).map((gid) => {
        const g = deals.get(gid);
        return g ? { name: g.Name, choose: g.NumberOfChoices, items: (g.DealItemVariations || []).length } : { id: gid };
      }),
    })),
  };
}

// ---------------- restaurant info ----------------
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

export function openingTimes(m) {
  const out = {};
  for (const ot of m.RestaurantInfo?.RestaurantOpeningTimes || []) {
    const svc = (ot.ServiceType || "all").toLowerCase();
    const days = {};
    for (const t of ot.TimesPerDay || []) days[t.DayOfWeek] = (t.Times || []).map((x) => `${x.FromLocalTime.slice(0, 5)}-${x.ToLocalTime.slice(0, 5)}`).join(", ") || "closed";
    out[svc] = Object.fromEntries(DAYS.map((d) => [d, days[d] || "closed"]));
  }
  if (!Object.keys(out).length) {
    // Fall back to the menu schedules.
    for (const menu of m.Menus || []) {
      for (const svc of menu.ServiceTypes || ["all"]) {
        const days = {};
        for (const s of menu.Schedules || []) days[s.DayOfWeek] = (s.Times || []).map((x) => `${x.FromLocalTime.slice(0, 5)}-${x.ToLocalTime.slice(0, 5)}`).join(", ");
        out[svc] = Object.fromEntries(DAYS.map((d) => [d, days[d] || "closed"]));
      }
    }
  }
  return out;
}

export async function ratingSummary(ids) {
  const r = await request(`${API}/restaurants/${TENANT}/reviews/aggregations`, { query: { restaurantIds: [].concat(ids).join(",") }, cacheMs: 5 * MIN });
  const TYPES = { 2: "food", 3: "delivery", 4: "service" };
  return (r.restaurantReviewAggregations || []).map((a) => ({
    restaurantId: a.restaurantId,
    stars: a.restaurantReviewScore?.restaurantScoreStars,
    score: a.restaurantReviewScore?.restaurantScoreValue,
    totalRatings: a.restaurantReviewScore?.totalRestaurantRatingCount,
    breakdown: Object.fromEntries((a.restaurantReviewBreakdowns || []).map((b) => [TYPES[b.ratingType] || `type${b.ratingType}`, { good: b.goodReviews, okay: b.indifferentReviews, bad: b.badReviews }])),
    distribution: Object.fromEntries(Object.entries(a.ratingDistributions || {}).map(([k, v]) => [`${k}★`, `${v.distributionCount} (${v.distributionPercentage}%)`])),
  }));
}

export async function reviews(id, { limit = 20, cursor, withCommentsOnly = false } = {}) {
  const r = await request(`${API}/restaurants/${TENANT}/${id}/reviews`, { query: { limit: Math.min(limit * (withCommentsOnly ? 3 : 1), 100), after: cursor } });
  let rs = (r.reviews || []).map((x) => ({
    date: x.rateDate?.slice(0, 10),
    name: x.customerName,
    stars: x.ratingAverage,
    comment: x.customerComments || undefined,
    restaurantReply: x.restaurantComments || undefined,
  }));
  if (withCommentsOnly) rs = rs.filter((x) => x.comment);
  return { reviews: rs.slice(0, limit), nextCursor: r.paging?.cursors?.after || null };
}

export async function promotions(id) {
  const r = await request(`${API}/restaurant/${TENANT}/${id}/promotions`, { cacheMs: 5 * MIN });
  const b = r?.promotionBanner?.fields?.data;
  if (!b) return null;
  const parts = b.subtitle?.content?.parts?.map((p) => p.text).join(" ");
  return [b.container?.content?.hero_text, parts].filter(Boolean).join(" ");
}

export async function restaurantDetails(ref, postcode) {
  const { id: rid, slug, discovery: disc, d } = await resolveRestaurant(ref, postcode);
  const m = await manifest(slug);
  const id = rid || m.RestaurantId;
  const ri = m.RestaurantInfo || {};
  const [dyn, rating, promo] = await Promise.allSettled([dynamicMenu(id), ratingSummary(id), promotions(id)]);
  const dy = dyn.value;
  return {
    id,
    slug,
    name: ri.Name,
    cuisines: (ri.CuisineTypes || []).map((c) => c.Name),
    halal: ri.IsHalal,
    address: ri.Location ? `${ri.Location.Address.replace(/\n/g, ", ")}, ${ri.Location.PostCode}` : undefined,
    coordinates: ri.Location ? { lat: ri.Location.Latitude, lng: ri.Location.Longitude } : undefined,
    allergenPhone: ri.AllergenPhoneNumber || undefined,
    description: ri.Description,
    tags: (dy?.TagDetails || []).map((t) => t.DisplayName),
    status: dy
      ? {
          temporarilyOffline: dy.IsTemporaryOffline,
          throttled: dy.IsThrottled,
          busy: dy.DeliveryAdjustment?.IsBusy,
          extraEtaMins: dy.DeliveryAdjustment?.ETAMinutes || 0,
          offlineServices: (dy.TempOffline || []).filter((x) => x.IsTempOffline).map((x) => x.ServiceType),
          unavailableItemCount: (dy.OfflineVariationIds || []).length,
        }
      : undefined,
    availabilityNearYou: disc ? shapeRestaurant(disc, d, { detailed: true }) : undefined,
    openingTimes: openingTimes(m),
    rating: rating.value?.[0],
    promotion: promo.value || undefined,
    menuCategories: (m.Menus?.[0]?.Categories || []).map((c) => c.Name),
    url: `${SITE}/restaurants-${slug}/menu`,
  };
}

// ---------------- search ----------------
export async function autocomplete(term, postcode, limit = 10) {
  const { lat, lng } = await locationFor(postcode);
  const r = await request(`${API}/search/autocomplete/${TENANT}`, { query: { searchTerm: term, latlong: `${lat},${lng}`, limit } });
  return (r.terms || []).map((t) => ({ term: t.term, type: t.classification, restaurantId: t.partnerId, slug: t.additional?.seoName, subtitle: t.additional?.subtitle }));
}

export async function searchDishes(term, postcode, limit = 20) {
  const { lat, lng } = await locationFor(postcode);
  const [r, d] = await Promise.all([
    request(`${API}/search/restaurants/${TENANT}`, { query: { searchTerm: term, latlong: `${lat},${lng}`, limit: Math.min(limit, 100) } }),
    discovery(postcode),
  ]);
  const byId = new Map(d.restaurants.map((x) => [x.id, x]));
  return {
    term,
    results: (r.restaurants || []).map((x) => {
      const disc = byId.get(x.restaurantId);
      return {
        restaurantId: x.restaurantId,
        ...(disc ? { name: disc.name, slug: disc.uniqueName, rating: disc.rating?.starRating, openNow: disc.isOpenNowForDelivery || disc.isOpenNowForCollection, deliveryFee: disc.deliveryCost } : {}),
        sponsored: !!x.sponsored || undefined,
        matchingProducts: (x.products || []).slice(0, 8).map((p) => ({ name: p.fullName || p.name, price: pounds(p.productPrice?.basePrice ?? p.price) })),
      };
    }),
  };
}

// ---------------- account (needs login) ----------------
const A = { auth: true };
export const account = {
  profile: () => request(`${API}/applications/${TENANT}/consumer/me`, A),
  addresses: () => request(`${API}/applications/${TENANT}/consumer/me/address`, A),
  orders: (q) => request(`${API}/consumer/me/orders/${TENANT}`, { ...A, query: q }),
  order: (id) => request(`${API}/consumer/me/orders/${TENANT}/${id}`, A),
  baskets: () => request(`${API}/consumer/me/baskets`, { ...A, query: { basketMode: "Single" } }),
  basket: (id) => request(`${API}/basket/${id}`, A),
  credit: () => request(`${API}/applications/consumer/me/accountcredit/${TENANT}/history`, A),
  takeawayPay: () => request(`${API}/consumers/${TENANT}/me/takeawaypay`, A),
  marketing: () => request(`${API}/consumers/${TENANT}/me/communication-preferences/marketing`, A),
  exclusions: () => request(`${API}/consumers/${TENANT}/me/exclusions`, A),
  giftcards: () => request(`${API}/consumers/${TENANT}/me/giftcard-redemptions`, A),
  memberships: () => request(`${REST}/consumers/${TENANT}/memberships`, A),
  jetPlus: () => request(`${REST}/applications/jetplushub/${TENANT}/me/memberships/current`, A),
  loyaltyState: () => request(`${REST}/applications/loyalty/${TENANT}/state`, A),
  loyaltySchemes: () => request(`${REST}/consumers/${TENANT}/me/connections/loyalty-schemes`, A),
  stampcard: (rid) => request(`${API}/consumers/${TENANT}/stampcards/status/${rid}`, A),
  offerNotifications: (ids) => request(`${API}/consumeroffers/notifications/${TENANT}`, { ...A, query: { restaurantIds: [].concat(ids).join(",") } }),
  checkout: (basketId) => request(`${API}/checkout/${TENANT}/${basketId}`, A),
  checkoutTimes: (basketId) => request(`${API}/checkout/${TENANT}/${basketId}/fulfilment/availabletimes`, A),
  paymentOptions: (checkoutId) => request(`${API}/payment/${TENANT}/options/${checkoutId}`, A),
  checkoutOptions: (basketId) => request(`${API}/checkout/${TENANT}/${basketId}/options`, A),
  wallet: () => request(`${REST}/consumers/${TENANT}/wallet`, A),
  createBasket: (body) => request(`${API}/basket`, { ...A, method: "POST", body }),
  deleteBasket: (id) => request(`${API}/basket/${id}`, { ...A, method: "DELETE" }),
};

// ---------------- cash check (basket probe; never places an order) ----------------
// Creating a basket returns ...PaymentDirectives.DisableCashPayment. We add the
// cheapest item that needs no choices, read that flag, then delete the basket.
// Menu files are fetched uncached here so a full-area scan doesn't hold ~250 menus in memory.
const raw = (url) => request(url);

function pickProbeItem(m, it, det, serviceType) {
  const menu = (m.Menus || []).find((x) => x.ServiceTypes?.includes(serviceType)) || m.Menus?.[0];
  if (!menu) return {};
  const inMenu = new Set(menu.Categories.flatMap((c) => c.ItemIds));
  const minOf = det ? new Map((det.ModifierGroups || []).map((g) => [g.Id, g.MinChoices || 0])) : null;
  const ok = (v) =>
    !v.DealOnly &&
    v.MenuGroupIds?.includes(menu.MenuGroupId) &&
    (!(v.ModifierGroupsIds || []).length || (minOf && v.ModifierGroupsIds.every((g) => minOf.get(g) === 0)));
  const v = it.Items.filter((i) => inMenu.has(i.Id))
    .flatMap((i) => i.Variations || [])
    .filter(ok)
    .sort((a, b) => a.BasePrice - b.BasePrice)[0];
  return { menu, v };
}

/** Returns { acceptsCash, restaurant, note?, cleanup: Promise<basketId|null> } - cleanup resolves to a leftover id if delete failed. */
export async function probeCash(slug, loc, serviceType = "delivery") {
  slug = slug.toLowerCase();
  const [m, it] = await Promise.all([raw(`${MENU_CDN}/${slug}_${TENANT}_manifest.json`), raw(`${MENU_CDN}/${slug}_${TENANT}_items.json`)]);
  let { menu, v } = pickProbeItem(m, it, null, serviceType);
  if (menu && !v) ({ menu, v } = pickProbeItem(m, it, await raw(`${MENU_CDN}/${slug}_${TENANT}_itemDetails.json`).catch(() => null), serviceType));
  const restaurant = m.RestaurantInfo?.Name;
  if (!v) return { restaurant, acceptsCash: null, note: menu ? "no item without required choices" : "no menu", cleanup: Promise.resolve(null) };

  const b = await account.createBasket({
    deals: [],
    products: [{ date: new Date().toISOString(), productId: v.Id, quantity: 1, customerNotes: "", modifierGroups: [], dealGroups: [] }],
    orderDetails: { location: { zipCode: loc.postcode, geoLocation: { latitude: loc.lat, longitude: loc.lng } } },
    menuGroupId: menu.MenuGroupId,
    restaurantSeoName: slug,
    serviceType,
    consents: [],
  });
  const id = b?.BasketId;
  const cleanup = id ? account.deleteBasket(id).then(() => null, () => id) : Promise.resolve(null);
  const f = JSON.stringify(b ?? {}).match(/"DisableCashPayment":(true|false)/);
  return { restaurant, acceptsCash: f ? f[1] === "false" : null, ...(f ? {} : { note: "no cash flag in basket" }), cleanup };
}

export async function checkCash(slug, postcode, serviceType = "delivery") {
  const r = await probeCash(slug, await locationFor(postcode), serviceType);
  const leftover = await r.cleanup;
  const { cleanup, ...rest } = r;
  return { slug: slug.toLowerCase(), ...rest, testBasketDeleted: !leftover, ...(leftover ? { leftoverBasketId: leftover } : {}) };
}