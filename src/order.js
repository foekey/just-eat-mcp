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
import { cashKnown } from "./cashscan.js";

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
  const { modifierGroups, picked, extra } = pickChoices(det, v, want.choices || [], item.Name);
  return {
    name: (v.Name ? `${item.Name} (${v.Name})` : item.Name) + (picked.length ? ` - ${picked.join(", ")}` : ""),
    variationId: v.Id,
    unitPrice: Math.round((v.BasePrice + extra) * 100) / 100,
    quantity: want.quantity || 1,
    notes: want.notes || "",
    modifierGroups,
  };
}

/**
 * Turns choice names ("No Salad", "Garlic Sauce", "2x Chilli Sauce") into the basket's
 * modifierGroups, checking each group's min/max. Required groups left empty are an error that
 * lists the options, so the model can ask the user.
 */
function pickChoices(det, v, wanted, itemName) {
  const groupById = new Map((det?.ModifierGroups || []).map((g) => [g.Id, g]));
  const setById = new Map((det?.ModifierSets || []).map((s) => [s.Id, s.Modifier || s]));
  const groups = (v.ModifierGroupsIds || []).map((id) => groupById.get(id)).filter(Boolean).map((g) => ({
    id: g.Id,
    name: g.Name,
    min: g.MinChoices || 0,
    max: g.MaxChoices || 0,
    options: (g.Modifiers || []).map((sid) => setById.get(sid)).filter(Boolean).map((m) => ({ id: m.Id, name: m.Name, price: m.AdditionPrice || 0 })),
  }));
  const chosen = new Map(groups.map((g) => [g.id, new Map()]));
  const norm = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  for (const raw of wanted) {
    const m = String(raw).trim().match(/^(\d+)\s*x\s*(.+)$/i);
    const qty = m ? Number(m[1]) : 1;
    const want = norm(m ? m[2] : raw);
    // Exact name first, then a group whose options contain it; prefer groups still needing picks.
    const hits = [];
    for (const g of groups) for (const o of g.options) if (norm(o.name) === want) hits.push({ g, o });
    if (!hits.length) for (const g of groups) for (const o of g.options) if (want.length >= 3 && norm(o.name).includes(want)) hits.push({ g, o });
    if (!hits.length) {
      throw new JustEatError(`"${raw}" isn't an option for ${itemName}. Options: ${groups.map((g) => `${g.name}: ${g.options.map((o) => o.name).join(" / ")}`).join("; ")}`, 400);
    }
    const count = (g) => [...chosen.get(g.id).values()].reduce((a, b) => a + b, 0);
    const hit = hits.find((h) => count(h.g) < (h.g.max || Infinity)) || hits[0];
    const sel = chosen.get(hit.g.id);
    sel.set(hit.o.id, (sel.get(hit.o.id) || 0) + qty);
  }
  const problems = [];
  for (const g of groups) {
    const n = [...chosen.get(g.id).values()].reduce((a, b) => a + b, 0);
    if (n < g.min) problems.push(`${g.name} (pick ${g.min}${g.max > g.min ? `-${g.max}` : ""}): ${g.options.map((o) => o.name + (o.price ? ` +£${o.price.toFixed(2)}` : "")).join(" / ")}`);
    if (g.max && n > g.max) problems.push(`${g.name}: at most ${g.max} (got ${n})`);
  }
  if (problems.length) throw new JustEatError(`${itemName} needs choices. Ask the user, then pass them in "choices". ${problems.join("; ")}`, 400);
  const picked = [], modifierGroups = [];
  let extra = 0;
  for (const g of groups) {
    const sel = chosen.get(g.id);
    if (!sel.size) continue;
    modifierGroups.push({ modifierGroupId: g.id, modifiers: [...sel].map(([modifierId, quantity]) => ({ modifierId, quantity })) });
    for (const [id, q] of sel) {
      const o = g.options.find((x) => x.id === id);
      picked.push(q > 1 ? `${q}x ${o.name}` : o.name);
      extra += (o.price || 0) * q;
    }
  }
  return { modifierGroups, picked, extra };
}
const pending = new Map();

// The payments endpoint wants to know which app is paying; these are what the website sends.
const APP_HEADERS = { "x-jet-application-id": "16", "x-jet-application-version": "1.0.0" };

function moneyOf(obj, keys) {
  for (const k of keys) {
    const v = k.split(".").reduce((o, p) => o?.[p], obj);
    if (typeof v === "number") return v;
  }
  return null;
}

/** Step 1: creates a basket and returns a summary + order_ref. Pays nothing. */
export async function prepareOrder({ slug, postcode, service = "delivery", items, deliverTo = null, payWith = "card", cashPaysWith = null }) {
  const { m, it, det } = await menuFiles(slug);
  const menu = (m.Menus || []).find((x) => x.ServiceTypes?.includes(service)) || m.Menus?.[0];
  if (!menu) throw new JustEatError("This restaurant has no menu right now.", 404);
  const lines = items.map((w) => findVariation({ it, det }, menu, w));
  const loc = await locationFor(postcode);

  const basket = await account.createBasket({
    deals: [],
    products: lines.map((l) => ({ date: new Date().toISOString(), productId: l.variationId, quantity: l.quantity, customerNotes: l.notes, modifierGroups: l.modifierGroups, dealGroups: [] })),
    orderDetails: { location: { zipCode: loc.postcode, geoLocation: { latitude: loc.lat, longitude: loc.lng } } },
    menuGroupId: menu.MenuGroupId,
    restaurantSeoName: slug,
    serviceType: service,
    consents: [],
  }).catch((e) => {
    if (/RestaurantDoesNotDeliverToLocation/.test(JSON.stringify(e.body ?? e.message)))
      throw new JustEatError(`This restaurant doesn't deliver to ${String(loc.postcode).toUpperCase().replace(/\s+/g, "").replace(/^(.+)(\d[A-Z]{2})$/, "$1 $2")}. Pick a place near that address, or choose collection.`, 400);
    throw e;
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
  // Cash on delivery: set the payment method now, because it changes the total (vouchers usually
  // can't be used with cash), so the user confirms the real amount.
  let cashError = null, paysWith = null;
  if (payWith === "cash") {
    const known = cashKnown(slug);
    if (known === false) cashError = "this takeaway doesn't take cash on delivery (from the cash check)";
    else
      try {
        const pre = await account.checkout(basketId);
        const pence = pre?.purchase?.total?.price?.amount;
        paysWith = Math.max(pence || 0, Math.round((cashPaysWith || 0) * 100));
        await request(`${API}/checkout/${TENANT}/${basketId}`, { ...A, method: "PATCH", body: [{ op: "add", path: "/payment", value: { methods: [{ type: "cash", additionalData: { paysWith } }] } }] });
      } catch (e) {
        cashError = e.message;
      }
  }
  const [checkout, payOpts] = await Promise.all([account.checkout(basketId).catch((e) => ({ error: e.message })), payWith === "cash" ? null : account.paymentOptions(basketId).catch((e) => ({ error: e.message }))]);
  const totalPence = checkout?.purchase?.total?.price?.amount;
  const total = totalPence != null ? totalPence / 100 : moneyOf(basket, ["BasketSummary.BasketTotals.Total", "BasketTotals.Total", "Total"]) ?? moneyOf(checkout, ["total", "basketTotal", "totals.total"]);
  if (payWith === "cash" && totalPence != null && paysWith < totalPence) paysWith = totalPence;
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
    payment:
      payWith === "cash"
        ? `Cash on delivery: pay the driver £${(total ?? 0).toFixed(2)}${paysWith && totalPence && paysWith > totalPence ? ` (you'll hand over £${(paysWith / 100).toFixed(2)}, change £${((paysWith - totalPence) / 100).toFixed(2)})` : " (exact amount)"}`
        : pick
          ? `Card: ${pick.preferred.label} (${pick.card.brand || "card"} ending ${pick.card.last4})`
          : null,
  };

  const problems = [];
  if (addressError) problems.push(`Couldn't set the delivery address: ${addressError}`);
  // The checkout delivers to the address Just Eat picked; never let an order go somewhere other
  // than the address the user switched to.
  const coPc = checkout?.fulfilment?.location?.address?.postalCode;
  const norm = (x) => String(x || "").replace(/\s+/g, "").toUpperCase();
  if (service === "delivery" && coPc && norm(coPc) !== norm(postcode))
    problems.push(`Just Eat would deliver this to ${summary.deliverTo}, not ${postcode}. Pick that address at checkout in the Just Eat app or site, or switch back with use_address.`);
  if (payWith === "cash") {
    if (cashError) problems.push(`Can't pay cash here: ${cashError}`);
  } else if (!preferred.length) problems.push("No preferred cards saved yet. Use set_preferred_cards first, or pay cash on delivery (pay_with: cash).");
  else if (!pick) problems.push(`None of your preferred cards is saved on your Just Eat account (saved: ${saved.map((s) => `${s.brand || "card"} ${s.last4}`).join(", ") || "none found"}). Add the card in the Just Eat app, or update set_preferred_cards.`);
  const issueText = { FULFILMENT_TIME_UNAVAILABLE: "the restaurant isn't taking orders right now (closed or not delivering at the moment)" };
  if (issues.length) problems.push(`Just Eat reports checkout issues: ${issues.map((i) => issueText[i.code] || i.code || JSON.stringify(i)).join("; ").slice(0, 400)}`);
  if (total == null) problems.push("Couldn't read the order total, so it won't be paid automatically.");

  if (problems.length) {
    await emptyBasket(basketId, loc.postcode).catch(() => {});
    return { ready: false, summary, problems };
  }

  const ref = crypto.randomBytes(4).toString("hex").toUpperCase();
  pending.set(ref, { basketId, zip: loc.postcode, total, totalPence, payWith, paysWith, card: pick?.card, summary, expires: Date.now() + PENDING_MS });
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

/** Step 2: places the order (card or cash on delivery). Caller must have confirmed with the user. */
export async function placeOrder(ref) {
  const p = pending.get(ref);
  if (!p || p.expires < Date.now()) {
    pending.delete(ref);
    throw new JustEatError("That order_ref is unknown or expired. Run prepare_order again.", 404);
  }
  pending.delete(ref); // one shot: never pay the same ref twice
  if (p.payWith === "cash") return placeCashOrder(p);

  // Price guard: stop if the basket total changed since the user confirmed it.
  const now = await account.basket(p.basketId);
  const total = moneyOf(now, ["BasketSummary.BasketTotals.Total", "BasketTotals.Total", "Total"]);
  if (total !== p.total) throw new JustEatError(`The total changed from £${p.total} to £${total}. Nothing was paid. Run prepare_order again.`, 409);

  const { raw } = p.card;
  const method = { type: raw.type && raw.type.toLowerCase() !== "cash" ? raw.type : "card", additionalData: { ...raw } };
  await request(`${API}/checkout/${TENANT}/${p.basketId}`, { ...A, method: "PATCH", body: [{ op: "add", path: "/payment", value: { methods: [method] } }] });
  const res = await request(`${API}/checkout/${TENANT}/${p.basketId}/payments`, {
    ...A, headers: APP_HEADERS,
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

/** Cash on delivery: exactly what the website sends (captured from a real cash order). */
async function placeCashOrder(p) {
  const co = await account.checkout(p.basketId);
  const pence = co?.purchase?.total?.price?.amount;
  if (pence !== p.totalPence)
    throw new JustEatError(`The total changed from £${(p.totalPence / 100).toFixed(2)} to £${(pence / 100).toFixed(2)}. Nothing was ordered. Run prepare_order again.`, 409);
  if (co?.issues?.length) throw new JustEatError(`Just Eat reports checkout issues, so nothing was ordered: ${JSON.stringify(co.issues).slice(0, 300)}`, 409);
  const paysWith = Math.max(p.paysWith || 0, pence);
  const res = await request(`${API}/checkout/${TENANT}/${p.basketId}/payments`, {
    ...A, headers: APP_HEADERS,
    method: "POST",
    body: {
      currency: "GBP",
      total: pence,
      methods: [{ type: "cash", amount: pence, fee: 0, additionalData: { paysWith }, messages: null }],
      returnUrl: `https://www.just-eat.co.uk/checkout?basket=${p.basketId}#checkout`,
    },
  });
  const accepted = res?.status?.code === "accepted";
  return {
    summary: p.summary,
    orderId: res?.status?.orderId || null,
    status: res?.status?.code || "unknown",
    ...(accepted
      ? { note: `Order placed. Pay the driver £${(pence / 100).toFixed(2)} in cash${paysWith > pence ? ` (have £${(paysWith / 100).toFixed(2)} ready, change £${((paysWith - pence) / 100).toFixed(2)})` : ""}. To cancel, do it straight away in the Just Eat app (Help with your order).` }
      : { note: "Just Eat didn't confirm the order. Check get_order_history before trying again, so you don't order twice.", response: JSON.stringify(res).slice(0, 400) }),
  };
}