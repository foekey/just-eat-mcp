// Starts the server over stdio and calls each tool once. Usage: npm test [-- POSTCODE]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PC = process.argv[2] || process.env.JUST_EAT_POSTCODE || "SW1A 1AA";
const client = new Client({ name: "claude-smoke-test", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["src/index.js"], env: { ...process.env, JUST_EAT_AUTO_LOGIN: "0", JUST_EAT_AUTO_SCAN: "0" } }));

const { tools } = await client.listTools();
console.log(`${tools.length} tools: ${tools.map((t) => t.name).join(", ")}\n`);

let failed = 0;
async function call(name, args) {
  const t0 = Date.now();
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text || "";
  const status = r.isError ? "FAIL" : "ok  ";
  if (r.isError) failed++;
  console.log(`${status} ${name} (${Date.now() - t0}ms) ${text.replace(/\s+/g, " ").slice(0, 220)}`);
  return r.isError ? null : JSON.parse(text);
}

const s = await call("search_restaurants", { postcode: PC, open_now: true, sort: "rating", limit: 5 });
await call("whats_open", { postcode: PC, limit: 3 });
await call("list_cuisines", { postcode: PC });
await call("list_filters", { postcode: PC });
await call("area_summary", { postcode: PC });
await call("top_rated", { postcode: PC, limit: 3 });
await call("cheapest_delivery", { postcode: PC, limit: 3 });
await call("fastest_delivery", { postcode: PC, limit: 3 });
await call("random_pick", { postcode: PC, count: 2 });
await call("autocomplete", { term: "piz", postcode: PC });
await call("search_dishes", { term: "margherita", postcode: PC, limit: 5 });

const any = s?.restaurants?.[0] || (await call("search_restaurants", { postcode: PC, limit: 1 })).restaurants[0];
const slug = any.slug, id = any.id;
await call("get_restaurant", { restaurant: slug, postcode: PC });
await call("get_restaurant", { restaurant: any.name, postcode: PC });
await call("get_opening_times", { restaurant: slug });
await call("get_menu", { restaurant: slug, compact: true });
const menu = await call("get_menu", { restaurant: id, postcode: PC });
const firstItem = menu?.categories?.find((c) => c.items.length)?.items[0];
await call("search_menu", { restaurant: slug, query: firstItem?.name?.split(" ")[0] || "chips" });
if (firstItem) await call("get_menu_item", { restaurant: slug, item: firstItem.id });
await call("get_reviews", { restaurant: slug, limit: 3 });
await call("get_rating_breakdown", { restaurant_ids: [id] });
await call("get_delivery_fees", { restaurant: id, postcode: PC });
await call("get_restaurant_status", { restaurant: slug });
await call("get_promotions", { restaurant_ids: [id] });
await call("compare_restaurants", { restaurants: s.restaurants.slice(0, 3).map((r) => r.id), postcode: PC });
await call("find_item_across_restaurants", { query: "chips", postcode: PC, restaurants_to_check: 5 });
await call("help_topics", { search: "refund missing item" });
await call("contact_support", {});
const auth = await call("auth_status", {});

if (auth?.loggedIn) {
  await call("debug_info", { lines: 20 });
  for (const n of ["get_profile", "get_saved_addresses", "get_order_history", "get_spending_summary", "get_baskets", "get_payment_methods", "get_account_credit", "get_loyalty"]) await call(n, {});
  if (process.env.SMOKE_CASH) await call("check_cash", { restaurant: slug, postcode: PC });
  // Full scan of places open now (results saved to .cash-cache.json).
  if (process.env.SMOKE_CASH) await call("find_cash_takeaways", { postcode: PC, wait_seconds: 120 }); // opens a hidden browser; opt in
  await call("get_stampcard", { restaurant_id: id });
  await call("get_offer_notifications", { restaurant_ids: [id] });
} else console.log("\n(not logged in - skipped account tools; run `npm run login`)");

console.log(failed ? `\n${failed} failed` : "\nall passed");
await client.close();
process.exit(failed ? 1 : 0);

