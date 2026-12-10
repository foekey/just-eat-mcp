// Area-wide cash scan. Runs in the background, saves results to disk, and never
// places an order. Each place is checked on the real checkout page (see sitecash.js),
// one at a time and spaced out so Just Eat doesn't rate-limit. Chains are skipped by
// default, and confirmed answers are cached for 7 days.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as je from "./justeat.js";
import { openChecker } from "./sitecash.js";
import { log } from "./debug.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_FILE = process.env.JUST_EAT_CASH_CACHE || path.join(ROOT, ".cash-cache.json");
const TTL = 7 * 24 * 3600_000; // cash policy rarely changes
const GAP_MS = Number(process.env.JUST_EAT_SCAN_GAP_MS) || 1500; // min gap between checks, across all workers
const CACHE_VERSION = 3; // v3 = read from the website's checkout payment list; older results were wrong

// ---------- persistent results ----------
let store = null;
let saveTimer = null;
function load() {
  if (!store) {
    try {
      store = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    } catch {
      store = {};
    }
  }
  return store;
}
function save(now = false) {
  const write = () => {
    saveTimer = null;
    try {
      // Merge with what other MCP servers on this computer saved meanwhile, keeping the newest answer.
      let disk = {};
      try {
        disk = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
      } catch {}
      for (const [k, v] of Object.entries(disk)) if (!store[k] || (v.checkedAt || 0) > (store[k].checkedAt || 0)) store[k] = v;
      fs.writeFileSync(CACHE_FILE, JSON.stringify(store));
    } catch {}
  };
  if (now) return write();
  saveTimer ||= setTimeout(write, 2000); // batch writes during a scan
}
const fresh = (slug) => {
  const r = load()[slug];
  return r && r.v === CACHE_VERSION && Date.now() - r.checkedAt < TTL && r.acceptsCash != null ? r : null;
};
function record(slug, name, acceptsCash) {
  if (acceptsCash == null) return; // only cache confirmed answers
  load()[slug] = { name, acceptsCash, checkedAt: Date.now(), v: CACHE_VERSION };
  save();
}

// ---------- chains ----------
const NATIONAL = [
  "mcdonald", "burger king", "kfc", "subway", "domino", "papa john", "pizza hut", "pizza express", "greggs", "starbucks",
  "costa", "caffè nero", "caffe nero", "taco bell", "five guys", "popeyes", "krispy kreme", "dunkin", "tesco", "sainsbury",
  "asda", "morrisons", "iceland", "co-op", "one stop", "budgens", "londis", "spar", "nisa", "premier", "boots", "superdrug",
  "cex", "wok & go", "yo!", "wagamama", "nando", "leon", "wingstop", "german doner kebab", "millie's cookies", "cake box",
  "heavenly desserts", "sizzling pubs", "ember inns", "shop 'n drive", "whsmith", "m&s", "marks & spencer", "aldi", "lidl",
  "waitrose", "holland & barrett", "chopstix", "toby carvery", "harvester", "hungry horse", "frankie & benny", "zizzi",
  "pizzaexpress", "bargain booze", "cooplands", "tim hortons", "wendy", "dirty burger", "itsu", "pret", "gourmet kings",
];
const brandOf = (name) => name.replace(/[®™]/g, "").split(/\s[-–|]\s/)[0].replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase();
function chainSet(restaurants) {
  const count = {};
  for (const r of restaurants) count[brandOf(r.name)] = (count[brandOf(r.name)] || 0) + 1;
  const isChain = (r) => count[brandOf(r.name)] > 1 || NATIONAL.some((b) => r.name.toLowerCase().includes(b));
  return new Set(restaurants.filter(isChain).map((r) => r.id));
}
const SHOP = /groceries|convenience|alcohol|pharmacy|electronics|pet-supplies|health-and-beauty|shops|gifts/;

// ---------- jobs ----------
const jobs = new Map(); // key -> job
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));

function summarise(job) {
  const rows = job.targets.map((t) => ({ ...t, acceptsCash: fresh(t.slug)?.acceptsCash ?? null, error: job.errors[t.slug] }));
  const group = (list) => ({
    cash: list.filter((x) => x.acceptsCash === true).map((x) => x.label),
    cardOnly: list.filter((x) => x.acceptsCash === false).map((x) => x.label),
    unknown: list
      .filter((x) => x.acceptsCash == null && (job.done.has(x.slug) || x.skipped))
      .map((x) => x.label + (x.skipped ? " (skipped)" : x.error ? ` (${x.error})` : "")),
    notCheckedYet: list.filter((x) => x.acceptsCash == null && !job.done.has(x.slug) && !x.skipped).length,
  });
  const checked = rows.filter((x) => x.acceptsCash != null);
  const cash = checked.filter((x) => x.acceptsCash).length;
  return {
    area: job.area,
    scope: job.openNowOnly ? "open now" : "every place delivering here",
    cashMeans: "pay the driver in cash on delivery",
    status: job.running ? "scanning" : job.stopReason || "done",
    progress: `${job.done.size}/${job.targets.length}`,
    ...(job.running ? {} : { tookSeconds: job.tookSeconds }),
    totals: { places: rows.length, acceptCash: cash, cardOnly: checked.length - cash, cashShare: checked.length ? `${Math.round((cash / checked.length) * 100)}%` : null },
    independents: group(rows.filter((x) => !x.chain)),
    chains: group(rows.filter((x) => x.chain)),
  };
}

async function run(job) {
  const t0 = Date.now();
  const queue = job.targets.filter((t) => !t.skipped && !job.done.has(t.slug));
  if (!queue.length) {
    job.tookSeconds = 0;
    job.running = false;
    return;
  }
  const loc = await je.locationFor(job.postcode);
  log("scan", `start ${job.area}: ${queue.length} to check, ${job.targets.length} targets`);
  const checker = await openChecker();
  let limited = 0;
  try {
    while (job.running && queue.length) {
      const t = queue.shift();
      await sleep(GAP_MS); // one place at a time, spaced out
      try {
        const r = await checker.check(t.slug, loc, t.service, t.minOrder);
        if (r.acceptsCash == null) job.errors[t.slug] = r.note;
        record(t.slug, t.name, r.acceptsCash);
        job.done.add(t.slug);
        limited = 0;
      } catch (e) {
        log("scan", `${t.slug} error ${e.status ?? "-"}: ${e.message}`);
        if (e.status === 429 || e.status === 503) {
          queue.unshift(t);
          if (++limited > 6) {
            job.running = false;
            job.stopReason = "paused: Just Eat is rate-limiting. Saved results are kept; asking again later resumes.";
          } else {
            const ra = Number(e.retryAfter) * 1000;
            await sleep(ra > 0 ? ra : 20_000 * limited);
          }
        } else if (e.status === 401 || e.status === 409) {
          job.running = false;
          job.stopReason = `stopped: ${e.message}`;
        } else {
          job.errors[t.slug] = e.message.replace(/^Just Eat API /, "").slice(0, 80);
          job.done.add(t.slug);
        }
      }
    }
  } finally {
    await checker.close();
    save(true);
  }
  job.tookSeconds = Math.round((Date.now() - t0) / 1000);
  job.running = false;
  log("scan", `end ${job.area}: ${job.done.size}/${job.targets.length} in ${job.tookSeconds}s ${job.stopReason || ""}`);
}
/**
 * Start (or check on) a scan of a postcode. Waits up to waitSeconds, then returns
 * whatever is known: already-saved results come back straight away.
 */
export async function scanArea({ postcode, openNowOnly = false, skipChains = true, includeShops = true, refresh = false, waitSeconds = 60 }) {
  const key = `${je.normPostcode(postcode)}|${openNowOnly}|${skipChains}|${includeShops}`;
  let job = jobs.get(key);
  const stale = job && !job.running && Date.now() - job.startedAt > 10 * 60_000; // open list changes through the day
  if (!job || refresh || stale || (!job.running && job.stopReason)) {
    const d = await je.discovery(postcode);
    let rs = d.restaurants.filter((r) => !r.isTestRestaurant && (r.isDelivery || r.isCollection));
    if (openNowOnly) rs = rs.filter((r) => r.isOpenNowForDelivery || r.isOpenNowForCollection);
    if (!includeShops) rs = rs.filter((r) => !r.cuisines.some((c) => SHOP.test(c.uniqueName)));
    const chains = chainSet(d.restaurants);
    if (refresh) for (const r of rs) delete load()[r.uniqueName.toLowerCase()];
    const targets = rs.map((r) => {
      const service = r.isOpenNowForDelivery || (!openNowOnly && r.isDelivery) ? "delivery" : "collection";
      const chain = chains.has(r.id);
      const rating = r.rating?.starRating ? ` ${r.rating.starRating}★` : "";
      return {
        slug: r.uniqueName.toLowerCase(),
        name: r.name,
        service,
        chain,
        skipped: chain && skipChains,
        minOrder: service === "delivery" ? r.minimumDeliveryValue || 0 : 0,
        label: `${r.name}${rating}${service === "collection" ? " (collection)" : ""}${r.isOpenNowForDelivery || r.isOpenNowForCollection ? "" : " (closed now)"}`,
      };
    });
    job = {
      postcode,
      openNowOnly,
      startedAt: Date.now(),
      area: `${d.metaData.area} (${d.metaData.district})`,
      targets,
      done: new Set(targets.filter((t) => fresh(t.slug)).map((t) => t.slug)),
      errors: {},
      running: true,
    };
    jobs.set(key, job);
    job.promise = run(job).catch((e) => {
      log("scan", `stopped: ${e.message} (status ${e.status ?? "-"})`);
      job.running = false;
      job.stopReason = `stopped: ${e.message}`;
    });
  }
  if (job.running && waitSeconds > 0) await Promise.race([job.promise, sleep(waitSeconds * 1000)]);
  return summarise(job);
}

/** Cached cash answer for a place: true / false, or null if not checked recently. */
export const cashKnown = (slug) => fresh(String(slug).toLowerCase())?.acceptsCash ?? null;

/** Single check that reuses saved results. */
export async function checkOne(slug, postcode, service) {
  slug = slug.toLowerCase();
  const hit = fresh(slug);
  if (hit) return { slug, restaurant: hit.name, acceptsCash: hit.acceptsCash, checkedAt: new Date(hit.checkedAt).toISOString() };
  const p = je.normPostcode(postcode);
  const d = await je.discovery(postcode);
  const info = d.restaurants.find((x) => x.uniqueName.toLowerCase() === slug);
  service ||= info && !info.isOpenNowForDelivery && info.isCollection ? "collection" : "delivery";
  const checker = await openChecker();
  try {
    const r = await checker.check(slug, await je.locationFor(p), service, service === "delivery" ? info?.minimumDeliveryValue || 0 : 0);
    record(slug, r.restaurant, r.acceptsCash);
    if (r.acceptsCash != null) save(true);
    return { slug, ...r };
  } finally {
    await checker.close();
  }
}

/** Silent background warm-up: scans the default postcode now and every `everyMinutes`. */
let autoStarted = false;
export function autoScan(postcode, everyMinutes = 20) {
  if (autoStarted) return;
  autoStarted = true;
  const go = () => scanArea({ postcode, waitSeconds: 0 }).catch(() => {});
  go();
  setInterval(go, everyMinutes * 60_000).unref();
}
