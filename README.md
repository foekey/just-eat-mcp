# just-eat-mcp

An MCP server for **Just Eat UK** (just-eat.co.uk). It has 50 tools. Most only look things up. Ordering is a separate two-step flow that pays with one of your preferred cards, and only after you confirm.

It uses the same unofficial APIs the Just Eat website calls. They aren't documented and can change without notice. Use it for personal projects only.

**Works with Claude and Codex only.** The server checks the client's name during the MCP handshake and disconnects anything that isn't Claude (Claude Code, Claude Desktop) or Codex (CLI, app, IDE extension).

## Setup

Needs Node.js 18 or newer.

```powershell
git clone https://github.com/foekey/just-eat-mcp
cd just-eat-mcp
npm install
npm test            # calls every public tool against the live API
```

In the commands below, replace `<path>` with the full path to `just-eat-mcp`.

**Address:** once you're logged in, the MCP works from your Just Eat account's default delivery address. To use somewhere else, ask to switch address. `use_address` takes one of your saved addresses (by number, postcode or words from it), a **new full address** (street, city, postcode), or just a postcode for browsing. It's remembered on this computer, and asking to switch back returns to the account default. Orders are delivered to the address in use, which fixes an account stuck on an old address. Just Eat's saved address book can't be edited through its API (its website can't either); a new address gets added to it by Just Eat once you order there. `JUST_EAT_POSTCODE` is only a fallback for when you're not logged in.

### Claude Code

```powershell
claude mcp add just-eat --scope user -- node <path>\src\index.js
```

### Claude Desktop

Add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "just-eat": {
      "command": "node",
      "args": ["<path>\\src\\index.js"]
    }
  }
}
```

### Codex

```powershell
codex mcp add just-eat -- node <path>\src\index.js
```

Or add this to `~/.codex/config.toml`:

```toml
[mcp_servers.just-eat]
command = "node"
args = ['<path>\src\index.js']
startup_timeout_sec = 30
tool_timeout_sec = 300
```

## Troubleshooting

Every reply ends with the version, e.g. `just-eat-mcp v1.2.0 (3c78088)`. If something fails, ask Claude or Codex to run `debug_info` and send the output to whoever maintains your copy. It shows the version, browser, login state (never tokens) and the last lines of `.debug.log`.

## Updating

Ask Claude or Codex to "update the Just Eat MCP" (the `update` tool), or run:

```powershell
npm run update
```

Either way it pulls the latest version from GitHub and reinstalls dependencies. Restart Claude or Codex afterwards. Installs from before the `update` tool existed need one manual update: run `git pull` then `npm install` in the `just-eat-mcp` folder.
## Logging in (only needed for account tools and ordering)

Tools that read restaurants, menus, reviews or what's open work without a login.

The MCP only opens a window by itself when there is no usable login: the first time it starts, or when Just Eat says the saved login has expired. Otherwise it opens one only when you ask: to log in, or for a cash check (that window opens off-screen and closes when done). Nothing runs in the background. When there is no login, it opens a separate Just Eat sign-in window (Brave, Chrome or Edge, using its own profile). Log in there as normal. The server picks the login up by itself, saves it and closes the window. You can also start it yourself with the `login` tool or:

```powershell
npm run login
```

The token is saved to `.tokens.json` (git-ignored) and refreshed automatically, and the model never sees it. The sign-in window keeps its own profile in `.browser-profile/` (git-ignored), so it doesn't share or clash with the Just Eat login in your normal browser. Set `JUST_EAT_AUTO_LOGIN=0` to stop the window opening on start. If no Chromium browser is installed, it falls back to a one-line console command you paste on just-eat.co.uk.

> The token gives full access to your Just Eat account, so keep `.tokens.json` private.

## Ordering

1. **Save your preferred cards once:** ask for `set_preferred_cards`, e.g. "my preferred cards are Monzo Visa ending 1234, then Amex ending 9876". They're kept in `.preferred-cards.json` (git-ignored), in order of preference. Only a label, brand and the last 4 digits are stored: the tool refuses card numbers, expiry dates and CVVs. The cards must already be saved on your Just Eat account.
2. **`prepare_order`** builds the basket and picks the first preferred card that's saved on your account. It pays nothing, and returns a summary (items, total, card, address) and an `order_ref`.
3. `prepare_order` fills in the checkout the way the website does: your name and phone from your profile, as soon as possible, and the delivery address in use. If Just Eat's checkout ends up with a different address, it stops instead of sending food to the wrong place.
4. **`place_order`** pays, but only after you confirm. The model must show you the summary and get a clear yes. Where the client supports it, the server also asks you directly in a confirmation prompt before paying. It stops if the total has changed since you confirmed, and each `order_ref` can only be paid once.

**Cash on delivery** works too: say "pay cash" (and e.g. "I'll pay with a £20 note" so the driver brings change). The summary shows the cash amount, you confirm the same way, and places the cash check found card-only are refused. Items with choices work: say them naturally ("large, no salad, garlic sauce") and Claude passes them as `choices`. If a required choice is missing, the MCP lists the options so Claude can ask you, and it checks each group's limits (e.g. "choose 2"). Meal deals aren't supported yet. If your bank asks for approval (3-D Secure), you get a link to approve it. Card payment uses Just Eat's unofficial checkout API, and has not yet been tested end-to-end with a real order.
## Tools

**Finding food** (no login needed)

| Tool | What it does |
|---|---|
| `search_restaurants` | Search by postcode, text, cuisine, filters, open now, rating, fees, min order, distance, new. Sort and paginate the results |
| `whats_open` | What's open now, open counts per cuisine, places opening soon |
| `area_summary` | Number of places, how many are open, free delivery, average rating, median fee, top cuisines |
| `list_cuisines` / `list_filters` | Cuisines and filter keys available at a postcode, with counts |
| `top_rated` | Best rated, with a minimum review count |
| `cheapest_delivery` / `fastest_delivery` | Lowest fee, or shortest ETA among open places |
| `random_pick` | Picks something at random for you |
| `autocomplete` | Just Eat's search suggestions |
| `search_dishes` | Find which places sell a dish, with prices |
| `find_item_across_restaurants` | Compare one item's price across several restaurants |
| `compare_restaurants` | Compare 2–6 places side by side |

**Restaurants** (no login needed)

| Tool | What it does |
|---|---|
| `get_restaurant` | Address, tags, live status, opening times, rating breakdown, promotion, menu categories |
| `get_menu` | Full menu with prices. Can return one category, or a compact list of categories |
| `search_menu` / `get_menu_item` | Search one menu. Item details: sizes, required choices, add-on prices |
| `get_opening_times` | Weekly delivery and collection hours |
| `get_reviews` / `get_rating_breakdown` | Reviews (paginated) and score for food, delivery and service |
| `get_delivery_fees` | Fee bands by basket value, and the minimum order |
| `get_restaurant_status` | Busy, offline, extra ETA, items currently unavailable |
| `get_promotions` | Current offer banner |

**Support** (no login needed)

`help_topics` and `contact_support` give curated links into the help centre. The help centre itself is behind bot protection, so the server can't read its articles.

**Your account** (login needed)

| Tool | What it does |
|---|---|
| `auth_status`, `get_profile` | Login status, address in use, profile, marketing preferences |
| `get_saved_addresses` / `use_address` | List your saved addresses, and switch to one of them, to a new full address, or to a postcode. Searches and scans follow it, and orders are delivered there |
| `get_order_history`, `get_order`, `get_spending_summary` | Orders, one order's details, total spent and favourite places |
| `get_payment_methods` | Takeaway Pay, account credit, and the checkout payment options for your active basket (saved cards, wallets, PayPal, cash) |
| `check_cash` | Whether one takeaway takes cash, read from Just Eat's own checkout page (Cash is the last payment option when it's offered). Runs in a hidden browser with a throwaway basket that's emptied straight after. Never places an order |
| `find_cash_takeaways` | Checks every open independent near a postcode the same way and lists cash vs card-only. Chains and supermarkets are skipped by default (`skip_chains: false` includes them). Checks run one at a time to avoid rate limits, and confirmed answers are cached in `.cash-cache.json` for 7 days, so repeat scans are instant |
| `get_account_credit` | Credit balance and history |
| `get_loyalty`, `get_stampcard`, `get_offer_notifications` | JET+, memberships, stamp cards, personal offers |
| `get_baskets`, `get_basket`, `get_delivery_times` | Active basket and available checkout time slots |
| `get_preferred_cards` / `set_preferred_cards` | Your preferred cards, stored locally (label, brand, last 4 only) |
| `prepare_order` / `place_order` / `cancel_prepared_order` | Order and pay with your preferred card, after you confirm |

Restaurants can be given by **slug** (`curryish-tandoori-and-grill-hull`), **id** (`288106`) or **name** (`Curryish`). An id or a name also needs a postcode.

## Where the data comes from

- `uk.api.just-eat.io`: discovery, search, reviews, promotions, live menu status, orders, baskets, checkout, payments
- `menu-globalmenucdn.je-apis.com/{slug}_uk_{manifest|items|itemDetails}.json`: full menus
- `rest.api.eu-west-1.production.jet-external.com`: memberships and loyalty
- `auth.just-eat.co.uk/connect/token`: token refresh (OAuth client `consumer_web_je`)
