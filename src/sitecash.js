// Cash check via the real website: creates a throwaway basket, opens Just Eat's own checkout
// page for it in a hidden browser (the MCP's own profile), reads the payment methods the page
// offers (Cash is the last one when it's there), then empties the basket. Never places an order.
import { API, MENU_CDN, SITE, TENANT, request, currentTokens, browserUser, adoptTokens } from "./client.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./browser.js";
import { log } from "./debug.js";
import { STORAGE_KEY } from "./autologin.js";

const A = { auth: true };

// Test baskets this MCP created but couldn't empty yet (e.g. rate-limited). They're retried
// before every scan, so nothing is left on the account and nothing needs reporting.
const PENDING_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".test-baskets.json");
const readPending = () => {
  try {
    return JSON.parse(fs.readFileSync(PENDING_FILE, "utf8"));
  } catch {
    return [];
  }
};
const writePending = (list) => {
  try {
    if (list.length) fs.writeFileSync(PENDING_FILE, JSON.stringify(list));
    else fs.rmSync(PENDING_FILE, { force: true });
  } catch {}
};

/** Empties a test basket, retrying a few times; remembers it for later if that still fails. */
async function cleanUp(id, zip) {
  for (let i = 0; i < 4; i++) {
    try {
      await emptyBasket(id, zip);
      return;
    } catch (e) {
      if (e.status === 404) return; // gone already
      await sleep(3000 * (i + 1));
    }
  }
  log("cash", `could not empty test basket ${id}; will retry next scan`);
  writePending([...readPending().filter((p) => p.id !== id), { id, zip }]);
}

/** Retries any test baskets left over from earlier runs. Silent. */
export async function cleanUpLeftovers() {
  const left = readPending();
  if (!left.length) return;
  const still = [];
  for (const p of left) {
    try {
      await emptyBasket(p.id, p.zip);
    } catch (e) {
      if (e.status !== 404) still.push(p);
    }
    await sleep(500);
  }
  writePending(still);
}

/** Removes every item from a basket (the same call the website makes). Baskets can't be deleted. */
export async function emptyBasket(id, zipCode) {
  const b = await request(`${API}/basket/${id}`, A);
  const ids = (b.BasketSummary?.Products || []).flatMap((p) => p.BasketProductIds || []);
  if (!ids.length) return;
  await request(`${API}/basket/${id}`, {
    ...A,
    method: "PUT",
    body: { basketId: id, orderDetails: { location: { zipCode: { value: zipCode } } }, product: { removed: ids.map((basketProductId) => ({ basketProductId })) } },
  });
}

function pickItem(m, it, det, service) {
  const menu = (m.Menus || []).find((x) => x.ServiceTypes?.includes(service)) || m.Menus?.[0];
  if (!menu) return {};
  const inMenu = new Set(menu.Categories.flatMap((c) => c.ItemIds));
  const minOf = det ? new Map((det.ModifierGroups || []).map((g) => [g.Id, g.MinChoices || 0])) : null;
  const ok = (v) =>
    !v.DealOnly &&
    v.BasePrice > 0 &&
    v.MenuGroupIds?.includes(menu.MenuGroupId) &&
    (!(v.ModifierGroupsIds || []).length || (minOf && v.ModifierGroupsIds.every((g) => minOf.get(g) === 0)));
  const v = it.Items.filter((i) => inMenu.has(i.Id))
    .flatMap((i) => i.Variations || [])
    .filter(ok)
    .sort((a, b) => a.BasePrice - b.BasePrice)[0];
  return { menu, v };
}

// Reads the checkout page's payment list from its app state.
const READ_OPTIONS = `(() => {
  if (/\\/account\\/login|\\/login/.test(location.pathname)) return { login: true };
  const el = document.querySelector('#__next *'); if (!el) return null;
  const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber')); let f = el[fk], st = null;
  while (f && !st) { st = f.memoizedProps?.store?.getState ? f.memoizedProps.store : null; f = f.return; }
  const po = st?.getState()?.common?.checkout?.paymentOptions;
  if (!po || !po.isFetchSucceeded) return null;
  return { types: po.options.map((o) => o.paymentType) };
})()`;

/**
 * Opens one browser window (the MCP's own profile, placed off-screen) for a batch of checks.
 * A normal window is used because Just Eat's bot protection blocks headless browsers.
 * The MCP's login is handed to the window first and taken back afterwards: Just Eat rotates
 * refresh tokens, so only one of them may hold the live token at a time.
 */
// Only one cash-check window per computer: Brave allows a profile to be used by one process,
// and two MCP servers (e.g. Claude Code and Codex) would otherwise fight over it.
const LOCK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".browser-profile.lock");
function takeLock() {
  try {
    const pid = Number(fs.readFileSync(LOCK, "utf8"));
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0); // still running?
        return false;
      } catch {}
    }
  } catch {}
  fs.writeFileSync(LOCK, String(process.pid));
  return true;
}
const dropLock = () => {
  try {
    if (Number(fs.readFileSync(LOCK, "utf8")) === process.pid) fs.rmSync(LOCK, { force: true });
  } catch {}
};

export async function openChecker() {
  if (!takeLock())
    throw Object.assign(new Error("Another cash scan is already running on this computer (another Claude or Codex window). Its results are shared, so ask again in a few minutes."), { status: 409 });
  try {
    return await openCheckerLocked();
  } catch (e) {
    dropLock();
    throw e;
  }
}

async function openCheckerLocked() {
  await cleanUpLeftovers().catch(() => {});
  const user = browserUser();
  if (!user) throw Object.assign(new Error("The cash check needs one sign-in through the login tool first (it opens a Just Eat window to log in)."), { status: 401 });
  const b = await launch({ url: `${SITE}/`, offscreen: true });
  log("cash", b ? `check window opened (${b.exe})` : "no browser found");
  if (!b) throw new Error("The cash check needs Brave, Chrome or Edge installed.");
  const page = await b.firstPage();
  let ok = false;
  let injected = null;
  try {
    for (let i = 0; i < 40 && !(await page.eval("document.readyState === 'complete' && location.host.includes('just-eat')").catch(() => false)); i++) await sleep(250);
    const t = await currentTokens();
    const u = { ...user, access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Math.floor(t.expires_at / 1000) };
    const home = await page.eval("location.href + ' | ' + document.title").catch((e) => "eval failed: " + e.message);
    log("cash", `home page: ${home}`);
    await page.eval(`localStorage[${JSON.stringify(STORAGE_KEY)}] = ${JSON.stringify(JSON.stringify(u))}; true`);
    // The website's server reads the login from the je-at / je-rt cookies (access / refresh token);
    // if those hold a retired token, checkout redirects to the login page. Set them to the live login.
    const exp = Math.floor(Date.now() / 1000) + 180 * 86400;
    for (const [name, value] of [["je-at", t.access_token], ["je-rt", t.refresh_token]])
      await page.send("Network.setCookie", { name, value, url: `${SITE}/`, path: "/", secure: true, expires: exp });
    injected = t.refresh_token;
    log("cash", `login handed to window, storage + cookies (token valid ${Math.round((t.expires_at - Date.now()) / 60000)} min)`);
    ok = true;
  } finally {
    if (!ok) b.close();
  }

  const check = async (slug, loc, service = "delivery", minOrder = 0) => {
    slug = slug.toLowerCase();
    const [m, it] = await Promise.all([request(`${MENU_CDN}/${slug}_${TENANT}_manifest.json`), request(`${MENU_CDN}/${slug}_${TENANT}_items.json`)]);
    let { menu, v } = pickItem(m, it, null, service);
    if (menu && !v) ({ menu, v } = pickItem(m, it, await request(`${MENU_CDN}/${slug}_${TENANT}_itemDetails.json`).catch(() => null), service));
    const restaurant = m.RestaurantInfo?.Name;
    if (!v) return { restaurant, acceptsCash: null, note: menu ? "no item without required choices" : "no menu" };

    const quantity = Math.min(50, Math.max(1, Math.ceil((minOrder || 0) / v.BasePrice)));
    const basket = await request(`${API}/basket`, {
      ...A,
      method: "POST",
      body: {
        deals: [],
        products: [{ date: new Date().toISOString(), productId: v.Id, quantity, customerNotes: "", modifierGroups: [], dealGroups: [] }],
        orderDetails: { location: { zipCode: loc.postcode, geoLocation: { latitude: loc.lat, longitude: loc.lng } } },
        menuGroupId: menu.MenuGroupId,
        restaurantSeoName: slug,
        serviceType: service,
        consents: [],
      },
    });
    const id = basket?.BasketId;
    try {
      await page.goto(`${SITE}/checkout?basket=${encodeURIComponent(id)}`);
      let r = null;
      for (let i = 0; i < 60 && !r; i++) {
        await sleep(300);
        r = await page.eval(READ_OPTIONS).catch(() => null);
      }
      if (r?.login || !r) {
        const where = await page.eval("location.pathname + ' | ' + document.title + ' | ' + document.body.innerText.slice(0, 160).replace(/\\s+/g, ' ')").catch((e) => "eval failed: " + e.message);
        log("cash", `${slug}: no payment list (${r?.login ? "login page" : "timeout"}) at ${where}`);
      }
      if (r?.login) throw Object.assign(new Error("Just Eat's checkout page sent the cash-check window to its login page, so nothing was checked. Signing in again is unlikely to help: run debug_info and send its log to whoever maintains this MCP."), { status: 401 });
      if (!r) return { restaurant, acceptsCash: null, note: "checkout page didn't load its payment options" };
      log("cash", `${slug}: ${r.types.includes("cash") ? "CASH" : "no cash"} [${r.types.join(",")}] qty ${quantity}`);
      return { restaurant, acceptsCash: r.types.includes("cash"), paymentMethods: r.types };
    } finally {
      if (id) await cleanUp(id, loc.postcode);
    }
  };

  const close = async () => {
    // Take the login back: the page may have refreshed it, which retires the token the MCP holds.
    const u = await page.eval(`(() => { try { return JSON.parse(localStorage[${JSON.stringify(STORAGE_KEY)}]) } catch { return null } })()`).catch(() => null);
    // The site may have refreshed the login in its cookies or its storage; keep whichever changed.
    const jar = await page.send("Network.getCookies", { urls: [`${SITE}/`] }).catch(() => ({ cookies: [] }));
    const cAt = jar.cookies.find((c) => c.name === "je-at")?.value, cRt = jar.cookies.find((c) => c.name === "je-rt")?.value;
    let newest = u;
    if (cRt && cRt !== injected && (!u?.refresh_token || u.refresh_token === injected)) {
      let expSec = 0;
      try { expSec = JSON.parse(Buffer.from(cAt.split(".")[1], "base64url").toString()).exp; } catch {}
      newest = { access_token: cAt, refresh_token: cRt, expires_at: expSec };
      log("cash", "site refreshed the login in its cookies; taking that one back");
    }
    page.close();
    b.close();
    log("cash", `check window closed; browser login ${newest?.refresh_token ? "present" : "missing"}`);
    if (newest?.refresh_token) adoptTokens(newest);
    dropLock();
  };
  return { check, close };
}
