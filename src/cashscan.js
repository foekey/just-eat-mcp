// Area-wide cash scan. Runs in the background, saves results to disk, and never
// places an order (see probeCash in justeat.js).
//
// Speed: up to MAX_WORKERS checks run at once. Rate limits halve that and back
// off; a run of successes adds one back. Test baskets are deleted in the
// background while the next check runs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as je from "./justeat.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_FILE = process.env.JUST_EAT_CASH_CACHE || path.join(ROOT, ".cash-cache.json");
const TTL = 7 * 24 * 3600_000; // cash policy rarely changes
const MAX_WORKERS = Number(process.env.JUST_EAT_SCAN_WORKERS) || 6;
const START_WORKERS = Math.min(4, MAX_WORKERS);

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
      fs.writeFileSync(CACHE_FILE, JSON.stringify(store));
    } catch {}
  };
  if (now) return write();
  saveTimer ||= setTimeout(write, 2000); // batch writes during a scan
}
const fresh = (slug) => {
  const r = load()[slug];
  return r && Date.now() - r.checkedAt < TTL && r.acceptsCash != null ? r : null;
};
function record(slug, name, acceptsCash) {
  load()[slug] = { name, acceptsCash, checkedAt: Date.now() };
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
  const rows = job.targets.map((t) => ({ ...t, acceptsCash: load()[t.slug]?.acceptsCash ?? null, error: job.errors[t.slug] }));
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
    scope: job.openNowOnly ? "open now" : "all listed",
    status: job.running ? "scanning" : job.stopReason || "done",
    progress: `${job.done.size}/${job.targets.length}`,
    ...(job.running ? {} : { tookSeconds: job.tookSeconds }),
    totals: { places: rows.length, acceptCash: cash, cardOnly: checked.length - cash, cashShare: checked.length ? `${Math.round((cash / checked.length) * 100)}%` : null },
    independents: group(rows.filter((x) => !x.chain)),
    chains: group(rows.filter((x) => x.chain)),
    ...(job.leftovers.length ? { leftoverTestBaskets: job.leftovers } : {}),
  };
}

async function run(job) {
  const t0 = Date.now();
  const queue = job.targets.filter((t) => !t.skipped && !job.done.has(t.slug));
  const loc = await je.locationFor(job.postcode);
  const cleanups = [];
  let limit = START_WORKERS, active = 0, streak = 0, limited = 0;

  const worker = async (n) => {
    while (job.running && queue.length) {
      if (n >= limit) {
        await sleep(400);
        continue;
      }
      const t = queue.shift();
      active++;
      try {
        const r = await je.probeCash(t.slug, loc, t.service);
        cleanups.push(r.cleanup.then((left) => left && job.leftovers.push({ restaurant: t.name, basketId: left })));
        if (r.acceptsCash == null) job.errors[t.slug] = r.note;
        record(t.slug, t.name, r.acceptsCash);
        job.done.add(t.slug);
        if (++streak >= 15 && limit < MAX_WORKERS) (limit++, (streak = 0));
      } catch (e) {
        if (e.status === 429 || e.status === 503) {
          queue.unshift(t);
          streak = 0;
          limit = Math.max(1, Math.floor(limit / 2));
          if (++limited > 6) {
            job.running = false;
            job.stopReason = "paused: Just Eat is rate-limiting. Saved results are kept; asking again later resumes.";
          } else await sleep(3000 * limited);
        } else if (e.status === 401) {
          job.running = false;
          job.stopReason = `stopped: ${e.message}`;
        } else {
          job.errors[t.slug] = e.message.replace(/^Just Eat API /, "").slice(0, 80);
          job.done.add(t.slug);
        }
      } finally {
        active--;
      }
    }
  };
  await Promise.all(Array.from({ length: MAX_WORKERS }, (_, n) => worker(n)));
  await Promise.allSettled(cleanups);
  save(true);
  job.tookSeconds = Math.round((Date.now() - t0) / 1000);
  job.running = false;
}

/**
 * Start (or check on) a scan of a postcode. Waits up to waitSeconds, then returns
 * whatever is known: already-saved results come back straight away.
 */
export async function scanArea({ postcode, openNowOnly = true, skipChains = false, includeShops = true, refresh = false, waitSeconds = 60 }) {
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
        label: `${r.name}${rating}${service === "collection" ? " (collection)" : ""}`,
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
      leftovers: job?.leftovers || [],
      running: true,
    };
    jobs.set(key, job);
    job.promise = run(job).catch((e) => {
      job.running = false;
      job.stopReason = `stopped: ${e.message}`;
    });
  }
  if (job.running && waitSeconds > 0) await Promise.race([job.promise, sleep(waitSeconds * 1000)]);
  return summarise(job);
}

/** Single check that reuses saved results. */
export async function checkOne(slug, postcode, service) {
  slug = slug.toLowerCase();
  const hit = fresh(slug);
  if (hit) return { slug, restaurant: hit.name, acceptsCash: hit.acceptsCash, checkedAt: new Date(hit.checkedAt).toISOString() };
  const r = await je.checkCash(slug, postcode, service);
  record(slug, r.restaurant, r.acceptsCash);
  save(true);
  return r;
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
