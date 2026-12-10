# just-eat-mcp

An MCP server for **Just Eat UK** (just-eat.co.uk). It has 44 tools that only read: it looks things up but never orders, pays or changes anything on your account. The one exception is the cash check, which creates a test basket and deletes it again.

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

In the commands below, replace `<path>` with the full path to `just-eat-mcp`. `JUST_EAT_POSTCODE` is optional: it's the default postcode for any tool that needs one.

### Claude Code

```powershell
claude mcp add just-eat --scope user --env JUST_EAT_POSTCODE="SW1A 1AA" -- node <path>\src\index.js
```

### Claude Desktop

Add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "just-eat": {
      "command": "node",
      "args": ["<path>\\src\\index.js"],
      "env": { "JUST_EAT_POSTCODE": "SW1A 1AA" }
    }
  }
}
```

### Codex

```powershell
codex mcp add just-eat --env JUST_EAT_POSTCODE="SW1A 1AA" -- node <path>\src\index.js
```

Or add this to `~/.codex/config.toml`:

```toml
[mcp_servers.just-eat]
command = "node"
args = ['<path>\src\index.js']
startup_timeout_sec = 30
tool_timeout_sec = 300

[mcp_servers.just-eat.env]
JUST_EAT_POSTCODE = "SW1A 1AA"
```

## Logging in (only needed for account tools)

Tools that read restaurants, menus, reviews or what's open work without a login. The account tools need your login:

```powershell
npm run login
```

Or just ask Claude or Codex to log you in: the MCP has a `login` tool that does the same thing.

Either way, it opens just-eat.co.uk and puts a one-line console command on your clipboard. Press F12, open the Console, paste with Ctrl+V and press Enter. That copies your token, and the login picks it up from the clipboard by itself. You never paste the token anywhere, and Claude never sees it. The login then clears the token from your clipboard.

The server saves the token to `.tokens.json` (git-ignored) and refreshes access tokens on its own. If an account tool is used before you've logged in, it says to call `login`.

> The token gives full access to your Just Eat account, so keep `.tokens.json` private. Just Eat may rotate refresh tokens. If the MCP and your browser keep using the same login, one of them may get logged out. To avoid that, log in from a private window, copy the token, then close the window.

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
| `compare_restaurants` | Compare 2â€“6 places side by side |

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
| `auth_status`, `get_profile`, `get_saved_addresses` | Login status, profile, marketing preferences, addresses |
| `get_order_history`, `get_order`, `get_spending_summary` | Orders, one order's details, total spent and favourite places |
| `get_payment_methods` | Takeaway Pay, account credit, and the checkout payment options for your active basket (saved cards, wallets, PayPal, cash) |
| `check_cash` | Whether one takeaway accepts cash. It creates a test basket with the cheapest item, reads Just Eat's `DisableCashPayment` flag, then deletes the basket. It never places an order |
| `find_cash_takeaways` | Checks **every** place listed for a postcode the same way, then lists independents and chains, each split into cash, card-only and unknown. A full area (~400 places) takes a few minutes in the background; call it again to see progress. Results are saved in `.cash-cache.json` for 7 days. `skip_chains` makes it faster by skipping chains and supermarkets |
| `get_account_credit`, `get_gift_card_redemptions` | Credit balance and history, redeemed gift cards |
| `get_loyalty`, `get_stampcard`, `get_offer_notifications` | JET+, memberships, stamp cards, personal offers |
| `get_baskets`, `get_basket`, `get_delivery_times` | Active basket and available checkout time slots |
| `get_dietary_exclusions` | Account exclusions, for example alcohol |

Restaurants can be given by **slug** (`curryish-tandoori-and-grill-hull`), **id** (`288106`) or **name** (`Curryish`). An id or a name also needs a postcode.

## Where the data comes from

- `uk.api.just-eat.io`: discovery, search, reviews, promotions, live menu status, orders, baskets, checkout, payments
- `menu-globalmenucdn.je-apis.com/{slug}_uk_{manifest|items|itemDetails}.json`: full menus
- `rest.api.eu-west-1.production.jet-external.com`: memberships and loyalty
- `auth.just-eat.co.uk/connect/token`: token refresh (OAuth client `consumer_web_je`)
