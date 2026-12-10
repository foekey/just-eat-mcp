// Card ordering: build a basket, pick a card from your preferred list, then pay only after
// the user confirms. Preferred cards live in a local, git-ignored file and hold only a label,
// brand and last 4 digits - never a card number, expiry or CVV.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { API, MENU_CDN, TENANT, request, JustEatError } from "./client.js";
import { account, locationFor } from "./justeat.js";
import { emptyBasket } from "./sitecash.js";
import { setCheckoutAddress } from "./location.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CARDS_FILE = process.env.JUST_EAT_CARDS_FILE || path.join(ROOT, ".preferred-cards.json");
const A = { auth: true };
const PENDING_MS = 15 * 60 * 1000;

// ---------------- preferred cards (local file) ----------------
export function readPreferredCards() {
  try {
    return JSON.parse(fs.readFileSync(CARDS_FILE, "utf8")).cards || [];
  } catch {
    return [];
  }
}

export function savePreferredCards(cards) {
  const clean = cards.map((c, i) => {
    const last4 = String(c.last4 ?? "").trim();
    if (!/^\d{4}$/.test(last4)) throw new JustEatError(`Card ${i + 1}: last4 must be exactly 4 digits.`, 400);
    const label = String(c.label || "").trim().slice(0, 40);
    const brand = String(c.brand || "").trim().slice(0, 20);
    // Refuse anything that looks like a full card number, expiry or CVV slipped into the text fields.
    if (/\d{5,}/.test(`${label} ${brand}`.replace(/[\s.-]/g, "")) || /\d{1,2}\s*\/\s*\d{2}|cvv|cvc|security code|expir/i.test(`${label} ${brand}`)) throw new JustEatError(`Card ${i + 1}: only a label, brand and last 4 digits are stored. Don't include card numbers, expiry dates or CVVs.`, 400);
    return { label: label || `${brand || "Card"} ending ${last4}`, brand: brand || undefined, last4 };
  });
  fs.writeFileSync(CARDS_FILE, JSON.stringify({ cards: clean, updated: new Date().toISOString() }, null, 2));
  return clean;
}

// ---------------- saved cards on the account ----------------
const LAST4_KEYS = ["lastFourDigits", "lastCardDigits", "last4", "lastDigits", "maskedCardNumber", "maskedPan", "cardNumber"];
const BRAND_KEYS = ["cardType", "brand", "scheme", "cardBrand", "type", "paymentMethodType"];

/** Finds objects that look like saved cards anywhere in the payment options response. */
export function findSavedCards(obj, out = []) {
  if (!obj || typeof obj !== "object") return out;
  if (Array.isArray(obj)) {
    for (const x of obj) findSavedCards(x, out);
    return out;
  }
  const k4 = LAST4_KEYS.find((k) => typeof obj[k] === "string" || typeof obj[k] === "number");
  const last4 = k4 ? String(obj[k4]).replace(/\D/g, "").slice(-4) : "";
  if (last4.length === 4) {
    const kb = BRAND_KEYS.find((k) => typeof obj[k] === "string" && obj[k].toLowerCase() !== "card");
    out.push({ brand: kb ? obj[kb] : undefined, last4, expired: obj.isExpired || obj.expired || undefined, raw: obj });
    return out;
  }
  for (const v of Object.values(obj)) findSavedCards(v, out);
  return out;
}

export function pickCard(saved, preferred) {
  for (const p of preferred) {
    const hit = saved.find((s) => s.last4 === p.last4 && !s.expired && (!p.brand || !s.brand || s.brand.toLowerCase().includes(p.brand.toLowerCase())));
    if (hit) return { card: hit, preferred: p };
  }
  return null;
}

// ---------------- building the basket ----------------
async function menuFiles(slug) {
  const [m, it, det] = await Promise.all([
    request(`${MENU_CDN}/${slug}_${TENANT}_manifest.json`, { cacheMs: 60_000 }),
    request(`${MENU_CDN}/${slug}_${TENANT}_items.json`, { cacheMs: 60_000 }),
    request(`${MENU_CDN}/${slug}_${TENANT}_itemDetails.json`, { cacheMs: 60_000 }).catch(() => null),
  ]);
  return { m, it, det };
}

function findVariation({ it, det }, menu, want) {
  const lc = String(want.item).toLowerCase();
  const inMenu = new Set(menu.Categories.flatMap((c) => c.ItemIds));
  const items = it.Items.filter((x) => inMenu.has(x.Id));
  const item =
    items.find((x) => x.Id === want.item || (x.Variations || []).some((v) => v.Id === want.item)) ||
    items.find((x) => x.Name.toLowerCase() === lc) ||
    items.find((x) => x.Name.toLowerCase().includes(lc));
  if (!item) throw new JustEatError(`No item matching "${want.item}" on this menu. Use search_menu to find the exact name.`, 404);
  const vars = (item.Variations || []).filter((v) => !v.DealOnly && v.MenuGroupIds?.includes(menu.MenuGroupId));
  const size = want.size?.toLowerCase();
  const v =
    vars.find((x) => x.Id === want.item) ||
    (size ? vars.find((x) => (x.Name || "").toLowerCase() === size) || vars.find((x) => (x.Name || "").toLowerCase().includes(size)) : null) ||
    (vars.length === 1 ? vars[0] : null);
  if (!v) throw new JustEatError(`"${item.Name}" comes in ${vars.map((x) => x.Name || "Regular").join(", ")}. Say which size.`, 400);
  const minOf = new Map((det?.ModifierGroups || []).map((g) => [g.Id, g]));
  const required = (v.ModifierGroupsIds || []).map((g) => minOf.get(g)).filter((g) => g && g.MinChoices > 0);
  if (required.length) throw new JustEatError(`"${item.Name}" needs choices (${required.map((g) => g.Name).join(", ")}). Items with required choices aren't supported yet: add that one in the Just Eat app.`, 400);
  return { name: v.Name ? `${item.Name} (${v.Name})` : item.Name, variationId: v.Id, unitPrice: v.BasePrice, quantity: want.quantity || 1, notes: want.notes || "" };
}

const pending = new Map();

function moneyOf(obj, keys) {
  for (const k of keys) {
    const v = k.split(".").reduce((o, p) => o?.[p], obj);
    if (typeof v === "number") return v;
  }
  return null;
}

/** Step 1: creates a basket and returns a summary + order_ref. Pays nothing. */
export async function prepareOrder({ slug, postcode, service = "delivery", items, deliverTo = null }) {
  const { m, it, det } = await menuFiles(slug);
  const menu = (m.Menus || []).find((x) => x.ServiceTypes?.includes(service)) || m.Menus?.[0];
  if (!menu) throw new JustEatError("This restaurant has no menu right now.", 404);
  const lines = items.map((w) => findVariation({ it, det }, menu, w));
  const loc = await locationFor(postcode);

  const basket = await account.createBasket({
    deals: [],
    products: lines.map((l) => ({ date: new Date().toISOString(), productId: l.variationId, quantity: l.quantity, customerNotes: l.notes, modifierGroups: [], dealGroups: [] })),
    orderDetails: { location: { zipCode: loc.postcode, geoLocation: { latitude: loc.lat, longitude: loc.lng } } },
    menuGroupId: menu.MenuGroupId,
    restaurantSeoName: slug,
    serviceType: service,
    consents: [],
  });
  const basketId = basket?.BasketId;
  if (!basketId) throw new JustEatError("Just Eat didn't create a basket.", 502);

  // Fill in what the website fills in at checkout: name + phone from the profile, ASAP time,
  // and the delivery address the user chose (or the account default).
  let addressError = null;
  try {
    const prof = await account.profile();
    const [firstName, ...rest] = String(prof.Name || "").trim().split(/\s+/);
    await request(`${API}/checkout/${TENANT}/${basketId}`, {
      auth: true,
      method: "PATCH",
      body: [
        { op: "add", path: "/customer", value: { firstName, lastName: rest.join(" "), phoneNumber: prof.PhoneNumber } },
        { op: "add", path: "/fulfilment/time", value: { asap: true, scheduled: null } },
      ],
    });
  } catch {}
  if (service === "delivery") {
    if (!deliverTo) addressError = "no delivery address: save one on the Just Eat account or give one with use_address";
    else
      try {
        await setCheckoutAddress(basketId, deliverTo);
      } catch (e) {
        addressError = e.message;
      }
  }
  const [checkout, payOpts] = await Promise.all([account.checkout(basketId).catch((e) => ({ error: e.message })), account.paymentOptions(basketId).catch((e) => ({ error: e.message }))]);
  const total = moneyOf(basket, ["BasketSummary.BasketTotals.Total", "BasketTotals.Total", "Total"]) ?? moneyOf(checkout, ["total", "basketTotal", "totals.total"]);
  const preferred = readPreferredCards();
  const saved = findSavedCards(payOpts);
  const pick = pickCard(saved, preferred);
  const issues = checkout?.issues || checkout?.Issues || [];

  const summary = {
    restaurant: m.RestaurantInfo?.Name,
    service,
    items: lines.map((l) => ({ name: l.name, quantity: l.quantity, unitPrice: l.unitPrice, ...(l.notes ? { notes: l.notes } : {}) })),
    total,
    deliverTo: (() => {
      const a = checkout?.fulfilment?.location?.address;
      return a ? [...(a.lines || []), a.locality, a.postalCode].filter(Boolean).join(", ") : service === "delivery" ? "your default Just Eat address" : undefined;
    })(),
    card: pick ? `${pick.preferred.label} (${pick.card.brand || "card"} ending ${pick.card.last4})` : null,
  };

  const problems = [];
  if (addressError) problems.push(`Couldn't set the delivery address: ${addressError}`);
  // The checkout delivers to the address Just Eat picked; never let an order go somewhere other
  // than the address the user switched to.
  const coPc = checkout?.fulfilment?.location?.address?.postalCode;
  const norm = (x) => String(x || "").replace(/\s+/g, "").toUpperCase();
  if (service === "delivery" && coPc && norm(coPc) !== norm(postcode))
    problems.push(`Just Eat would deliver this to ${summary.deliverTo}, not ${postcode}. Pick that address at checkout in the Just Eat app or site, or switch back with use_address.`);
  if (!preferred.length) problems.push("No preferred cards saved yet. Use set_preferred_cards first.");
  else if (!pick) problems.push(`None of your preferred cards is saved on your Just Eat account (saved: ${saved.map((s) => `${s.brand || "card"} ${s.last4}`).join(", ") || "none found"}). Add the card in the Just Eat app, or update set_preferred_cards.`);
  if (issues.length) problems.push(`Just Eat reports checkout issues: ${JSON.stringify(issues).slice(0, 400)}`);
  if (total == null) problems.push("Couldn't read the order total, so it won't be paid automatically.");

  if (problems.length) {
    await emptyBasket(basketId, loc.postcode).catch(() => {});
    return { ready: false, summary, problems };
  }

  const ref = crypto.randomBytes(4).toString("hex").toUpperCase();
  pending.set(ref, { basketId, zip: loc.postcode, total, card: pick.card, summary, expires: Date.now() + PENDING_MS });
  return {
    ready: true,
    order_ref: ref,
    summary,
    next: `Show this summary to the user and ask them to confirm. Only after they clearly say yes, call place_order with order_ref "${ref}" and user_confirmation "PAY ${ref}". The ref expires in 15 minutes.`,
  };
}

export function peekPending(ref) {
  const p = pending.get(ref);
  return p && p.expires > Date.now() ? p : null;
}

export async function cancelPending(ref) {
  const p = pending.get(ref);
  pending.delete(ref);
  if (!p) return false;
  await emptyBasket(p.basketId, p.zip).catch(() => {});
  return true;
}

/** Step 2: pays with the chosen card. Caller must have confirmed with the user. */
export async function placeOrder(ref) {
  const p = pending.get(ref);
  if (!p || p.expires < Date.now()) {
    pending.delete(ref);
    throw new JustEatError("That order_ref is unknown or expired. Run prepare_order again.", 404);
  }
  pending.delete(ref); // one shot: never pay the same ref twice

  // Price guard: stop if the basket total changed since the user confirmed it.
  const now = await account.basket(p.basketId);
  const total = moneyOf(now, ["BasketSummary.BasketTotals.Total", "BasketTotals.Total", "Total"]);
  if (total !== p.total) throw new JustEatError(`The total changed from £${p.total} to £${total}. Nothing was paid. Run prepare_order again.`, 409);

  const { raw } = p.card;
  const method = { type: raw.type && raw.type.toLowerCase() !== "cash" ? raw.type : "card", additionalData: { ...raw } };
  await request(`${API}/checkout/${TENANT}/${p.basketId}`, { ...A, method: "PATCH", body: [{ op: "add", path: "/payment", value: { methods: [method] } }] });
  const res = await request(`${API}/checkout/${TENANT}/${p.basketId}/payments`, {
    ...A,
    method: "POST",
    body: { currency: "GBP", total: Math.round(p.total * 100), methods: [method] },
  });

  const text = JSON.stringify(res ?? {});
  const orderId = res?.orderId || res?.OrderId || text.match(/"orderId"\s*:\s*"([^"]+)"/i)?.[1];
  const actionUrl = text.match(/"(?:redirectUrl|url|actionUrl|challengeUrl)"\s*:\s*"(https:[^"]+)"/i)?.[1];
  return {
    summary: p.summary,
    orderId: orderId || null,
    ...(actionUrl ? { needsApproval: actionUrl, note: "Your bank wants you to approve this payment. Open the link and approve it; the order goes through once you do." } : {}),
    ...(!orderId && !actionUrl ? { note: "Just Eat didn't return an order id. Check get_order_history before trying again, so you don't order twice.", response: text.slice(0, 600) } : {}),
  };
}
