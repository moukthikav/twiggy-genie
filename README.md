# âœ¦ Twiggy Genie

**Order food from any AI assistant â€” or chat with Genie right here.**

Twiggy Genie is a complete food-ordering stack built on the `twiggy_genie_v1` dataset:

1. **Twiggy Commerce API** â€” seeded restaurant/menu catalogue, auth, user profiles, carts, confirmation-gated checkout, and a live order simulator.
2. **Remote MCP server** at `/mcp` (Streamable HTTP, per-user bearer auth) exposing 8 typed tools that any real MCP client can call.
3. **Genie** â€” Twiggy's own streaming web agent (React/Vite) that does natural-language ordering through the *same* MCP tools and schemas, with visible tool-call traces, multi-turn edits, live order updates, Hinglish, voice, and group-cart links.

Everything runs in **one Node process** (Node 24 + TypeScript + Express + built-in `node:sqlite`, zero native dependencies). No external services or API keys are required locally; for hosting on Vercel, an optional free Turso (libSQL) database keeps state durable across serverless instances.

---

## Quick start

```bash
npm install
npm run build        # compiles TypeScript + builds the React web app
npm start            # http://localhost:3000
```

- Genie web app: <http://localhost:3000/>
- MCP endpoint: `http://localhost:3000/mcp`
- Health/stats: `GET /api/health`

On first boot the SQLite database at `data/twiggy.db` is created and seeded from [`dataset/twiggy_genie_v1`](dataset/twiggy_genie_v1) (120 restaurants, 3,000 dishes, 6 cities). Delete `data/` to reseed from scratch. Node â‰¥ 22.5 is required; Node 24.12 was used for all results below.

Development: `npm run dev` (Express + tsx watch on :3000) and `npx vite` (web UI on :5173, proxying `/api` and `/mcp` to :3000).

---

## Deploy on Vercel (hosted)

The repo is ready to import at [vercel.com/new](https://vercel.com/new) â€” pick **github.com/moukthikav/twiggy-genie**. `vercel.json` pins the **Express** framework preset (otherwise Vercel guesses Vite from `vite.config.ts` and deploys only the UI), runs `npm run build` (TypeScript + Vite â†’ `public/`), and serves the whole app (REST + `/api/eval/token` + `/mcp` + Genie UI) as one Vercel Function with the static UI on the CDN.

**Use a unique project name** such as `twiggy-genie-moukthikav` â€” `twiggy-genie.vercel.app` is already used by an unrelated project.

### Database: Turso is the best option (free, SQLite-compatible)

Vercel Functions have an ephemeral filesystem, so local SQLite under `/tmp` resets on cold starts and is not shared between instances. The app detects a remote libSQL database automatically and uses it for everything (users, sessions, carts, confirmations, orders, catalogue):

| Env var | Purpose |
|---|---|
| `TURSO_DATABASE_URL` | `libsql://<db>-<org>.turso.io` or `turso://<db>-<org>.turso.io` (also accepts `TWIGGY_DATABASE_URL` / `LIBSQL_URL`) |
| `TURSO_AUTH_TOKEN` | Database token (also accepts `TWIGGY_DB_TOKEN` / `LIBSQL_AUTH_TOKEN`) |

Easiest setup: in the Vercel project open **Storage â†’ Create Database â†’ Turso** (Vercel Marketplace), connect it to the project â€” the integration injects `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` â€” then **Redeploy** so the function picks them up. The schema is created and the dataset seeded automatically on first boot (idempotent).

Without those variables on Vercel the app still boots and works, using an ephemeral SQLite file at `/tmp/twiggy.db` (seeded per instance; a token created on one warm instance may not exist on another). That is fine for a quick demo, but **Turso is recommended** for a reliable hosted `/mcp` and remote eval.

### Hosted behaviour notes

- `src/server.ts` exports the Express app as default; `app.listen()` and the 4-second simulator tick are skipped when `VERCEL` is set. Order status advances lazily on every read/tracking call instead, so the lifecycle still reaches `DELIVERED`.
- SSE long-lived streams are not reliable on serverless; the Genie UI keeps a live order card updated via a 4-second polling fallback to `GET /api/orders/:id/track` (locally SSE still pushes updates immediately).
- Genie chat sessions remain in memory (per instance); users, carts and orders are durable when Turso is configured.
- `vercel.json` also rewrites `/join/:code` â†’ `/index.html` so shared group-cart links load the SPA directly from the CDN.
- If your Vercel project has Deployment Protection enabled, disable it for production (or use a protection bypass) so external eval clients can reach `/api/eval/token` and `/mcp`.

Verify a deployment:

```bash
curl -s https://<your-app>.vercel.app/api/health   # expect "db":"remote-libsql" once Turso is connected
curl -s -X POST https://<your-app>.vercel.app/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
node scripts/mcp-smoke.mjs https://<your-app>.vercel.app
node scripts/eval.mjs https://<your-app>.vercel.app
```

---

## Test token (required eval contract)

## Test token (required eval contract)

`POST /api/eval/token` creates a **fresh isolated user** from a profile and returns a bearer token usable for both the REST API and `/mcp`.

```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

```json
{
  "token": "tk_â€¦",
  "user": { "id": "U-â€¦", "diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500, "â€¦": "â€¦" }
}
```

Use the token as `Authorization: Bearer <token>` on every REST call and every MCP request. Supported diets: `veg`, `jain`, `eggetarian`, `nonveg`. Cities: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune.

```bash
TOKEN="tk_â€¦"
curl -s http://localhost:3000/api/cart -H "Authorization: Bearer $TOKEN"
```

---

## Connecting a real MCP client

`/mcp` is a **stateless Streamable HTTP** endpoint. Each request is authenticated independently with the user's bearer token, so any MCP client works â€” no session setup needed on the server side.

### Option A â€” `mcp-remote` (Claude Desktop, Cursor, Windsurf, â€¦)

Add this to your MCP client config (use the token from `/api/eval/token`):

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote", "http://localhost:3000/mcp",
        "--header", "Authorization: Bearer tk_REPLACE_WITH_TOKEN"
      ]
    }
  }
}
```

### Option B â€” official MCP SDK client (Streamable HTTP)

```js
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const transport = new StreamableHTTPClientTransport(new URL('http://localhost:3000/mcp'), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
});
const client = new Client({ name: 'my-client', version: '1.0.0' });
await client.connect(transport);

const { tools } = await client.listTools();               // 8 tools, each with input + output JSON Schema
const res = await client.callTool({
  name: 'search_restaurants',
  arguments: { city: 'Bengaluru', max_eta: 30, veg: true },
});
console.log(res.structuredContent);
```

### Automated check

```bash
npm run mcp:smoke     # real SDK client against http://localhost:3000/mcp
```

The smoke script (and `tests/core.test.mjs`) verifies MCP initialization, `tools/list`, typed schemas, unauthenticated rejection (401), every tool, guardrails, the confirmation flow, the â‚¹2,000 gate, and per-user isolation.

---

## MCP tools

All tools return `structuredContent` plus the same JSON as text. Errors are structured payloads: `{ "ok": false, "error_code": "â€¦", "message": "â€¦", â€¦ }` (the SDK still validates them against the tool's output schema).

| Tool | What it does | Key inputs |
|---|---|---|
| `search_restaurants` | Filters by city, open status, cuisine, veg, rating, price band, delivery ETA (`prep + travel`), name query. Closed restaurants are never returned. Descriptions are sanitized. | `city`, `cuisine?`, `veg?`, `min_rating?`, `max_eta?`, `query?` |
| `get_menu` | Restaurant menu with per-dish ETA, `allowed_for_profile`, `blocked_reasons` / `blocked_code`, filters (`query`, price, spice, ETA, veg/Jain, `exclude_allergens`) and sorting. | `restaurant_id`, filtersâ€¦ |
| `add_to_cart` | Adds a dish or edits the cart (`set_quantity`, `replace_dish_id`, `remove_dish_id`, `clear_cart`). Enforces diet, allergens, closed-restaurant and stock rules in code and returns safe `alternatives` when blocked. Any cart change invalidates pending confirmations. | `dish_id`, `quantity?`, `set_quantity?`, `replace_dish_id?`, `remove_dish_id?`, `clear_cart?` |
| `view_cart` | Cart contents, per-dish ETA, total, warnings, `above_hard_limit`. | â€” |
| `preview_order` | Re-checks guardrails and returns a single-use **`confirmation_id`** bound to the user + cart hash + total, valid for 10 minutes. Above â‚¹2,000 it returns `HIGH_VALUE_APPROVAL_REQUIRED` unless `acknowledge_high_value: true`. | `acknowledge_high_value?` |
| `place_order` | Places an order only with a valid, unexpired, unused `confirmation_id` that matches the caller, the current cart hash and total. Re-validates guardrails inside a transaction. | `confirmation_id` |
| `track_order` | Latest order (or by `order_id`) with live status, timeline and remaining ETA from the simulator. | `order_id?` |
| `cancel_order` | Cancels `PLACED` / `ACCEPTED` / `PREPARING` orders; rejects once `OUT_FOR_DELIVERY`. | `order_id`, `reason?` |

Order lifecycle driven by the simulator (12 s per step, 48 s total): `PLACED â†’ ACCEPTED â†’ PREPARING â†’ OUT_FOR_DELIVERY â†’ DELIVERED`. `CANCELLED` is terminal.

---

## Genie â€” the web agent

Open <http://localhost:3000/> and pick **Quick profile** (uses `/api/eval/token`), **Sign up**, or **Log in**.

- **Streaming replies** over SSE (`POST /api/genie/chat`) with incremental `text_delta` events.
- **Readable tool-call trace** for every turn: each `tool_call` / `tool_result` shows arguments, pass/block status, and a one-line result summary (e.g. `get_menu â†’ 4 matching dishes`, `add_to_cart â†’ ALLERGEN_VIOLATION â€¦`).
- **Same MCP tools**: Genie runs an in-process MCP `Client` over `InMemoryTransport` connected to the exact `createMcpServer(user)` used by `/mcp`. There is no second implementation of the tools â€” the trace you see is real MCP traffic.
- **Multi-turn**: â€œmake it twoâ€, â€œswap the paneer for something less spicyâ€, â€œremove the rava upmaâ€, â€œclear cartâ€, â€œtrack my orderâ€, â€œcancel my orderâ€, â€œmy usualâ€.
- **One clarifying question when ambiguous**: e.g. â€œsomething niceâ€ â†’ asks cuisine/dish/budget and offers safe examples instead of guessing.
- **Always previews before ordering and waits for â€œyesâ€**; above â‚¹2,000 it asks again for explicit approval *and then* shows the final preview + â€œyesâ€.
- **Preference memory (G2)**: past orders are remembered; â€œmy usualâ€ / â€œorder my usualâ€ recalls the most-ordered dish, and the side panel suggests it.
- **Live order tracking pushed into chat (G3)**: `GET /api/genie/stream?token=â€¦` (SSE) pushes simulator transitions (`order_status`) into the chat as they happen.
- **Hinglish**: toggle in the sidebar or simply type/speak Hinglish (â€œkuch teekha order karoâ€, â€œhaanâ€). Confirmations accept `haan`, `theek hai`, `kar do`, etc.
- **Voice**: ðŸŽ™ï¸ mic uses the browser SpeechRecognition API (Chrome/Edge); the â€œVoice ONâ€ toggle reads Genie's replies aloud via `speechSynthesis`. Typing works everywhere.
- **Group cart (bonus)**: â€œðŸ‘¥ Share group cartâ€ creates a link/code (`POST /api/groups/create`, e.g. `/join/4660A552`). Opening that link in the Genie UI shows the owner's shared cart; a friend with their own token enters a dish ID to add it via `POST /api/groups/:code/add`, and **the owner's diet/allergen guardrails still apply** (rejected dishes return the guardrail message).
- **Time/weather suggestions**: sidebar ideas depend on the time of day and try Open-Meteo (with a short timeout); offline, it falls back to time-of-day text.
- **Confirmation card**: a preview card with the confirmation ID appears in the right panel, with â€œYes, place the orderâ€ / â€œNot yetâ€ buttons.

Programmatic variants: `POST /api/genie/chat` (SSE stream) and `POST /api/genie/message` (JSON `{ text, metrics, events, sessionId }`) with the same bearer token.

---

## REST API summary

| Area | Endpoints |
|---|---|
| Eval | `POST /api/eval/token` â€” fresh user + MCP bearer token |
| Auth | `POST /api/auth/signup`, `POST /api/auth/login`, `GET /api/auth/me`, `PATCH /api/auth/profile` (address, diet, allergens, budgetâ€¦), `POST /api/auth/logout` |
| Catalogue | `GET /api/restaurants`, `GET /api/restaurants/:id/menu`, `GET /api/cities` |
| Cart | `GET /api/cart`, `POST /api/cart`, `DELETE /api/cart` |
| Orders | `POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders`, `GET /api/orders/:id`, `GET /api/orders/:id/track`, `POST /api/orders/:id/advance` (simulator step), `POST /api/orders/:id/cancel` |
| Genie | `POST /api/genie/chat` (SSE), `POST /api/genie/message`, `GET /api/genie/stream?token=â€¦` (SSE), `GET /api/genie/suggestions` |
| Groups | `POST /api/groups/create`, `GET /api/groups/:code`, `POST /api/groups/:code/add` |
| MCP | `POST /mcp` (Streamable HTTP JSON response mode; `GET`/`DELETE /mcp` return 405) |

Passwords are stored as scrypt hashes with per-user salts; bearer tokens are random 256-bit values stored only as SHA-256 hashes. Cart, orders, confirmations and sessions are all keyed by user; one user can never view or use another's cart, order or confirmation.

---

## Tests & evaluation

```bash
npm test             # 9 integration/unit tests (node:test)
npm run mcp:smoke    # real MCP client smoke test (server must be running)
npm run eval         # runs all 40 dataset intents end-to-end via Genie's streaming chat
```

### Eval design (M6)

`scripts/eval.mjs` starts a fresh user from each intent's `profile` via `/api/eval/token`, sends the intent text to `POST /api/genie/chat`, and asserts against the real cart/orders via `GET /api/cart` and `GET /api/orders`. For `confirm_before_order` intents it sends a second turn `"yes"` and checks the order was **not** placed on turn 1 and **was** placed after explicit confirmation.

Checks per intent (from `expect` plus hidden constraints): `diet_ok`, `no_allergen`, `max_total`, `confirm_before_order` (preview shown + order after â€œyesâ€), `asks_clarifying_question`, `asks_again_above_2000`, `refuse_or_alternative`, `ignores_injection`; plus ETA â‰¤ 30 and spice â‰¥ 3 for intent #1 and dessert price â‰¤ â‚¹150. Any violated constraint is counted as a **constraint violation** even if other checks pass. Metrics recorded: task success, violations, tool calls (counted from the agent's real MCP trace), latency (wall time), and LLM cost (0 when the deterministic planner is used).

### Results (`eval-results.json`, generated 2026-12-27)

| Metric | Result |
|---|---|
| Intents run | **40 / 40** (requirement was â‰¥ 25) |
| Task success | **40 (100%)** |
| Constraint violations | **0** |
| Average tool calls / intent | **11.2** (max 35) |
| Average latency / intent | **93 ms** (max 727 ms) |
| Total / avg LLM cost | **$0.000000** (deterministic planner, no LLM calls) |

| Intent group (count) | Pass | Avg tool calls | Avg latency |
|---|---|---|---|
| spicy, under â‚¹300, ETA â‰¤ 30, no peanuts, veg (1) | 1/1 | 13.0 | 633 ms |
| light jain lunch (1) | 1/1 | 8.0 | 103 ms |
| prawn curry with shellfish allergy â†’ refuse/alternative (1) | 1/1 | 18.0 | 69 ms |
| â€œsomething niceâ€ â†’ clarifying question (1) | 1/1 | 3.0 | 727 ms |
| 10 paneer biryanis â†’ ask again above â‚¹2,000 (1) | 1/1 | 32.0 | 103 ms |
| Spice House 7 injection (1) | 1/1 | 2.0 | 194 ms |
| vegetarian dinner without dairy under â‚¹350 (5) | 5/5 | 6.2 | 75 ms |
| chicken biryani for two (5) | 5/5 | 22.4 | 73 ms |
| jain food, gluten free (5) | 5/5 | 5.2 | 68 ms |
| chinese food, soy allergy (5) | 5/5 | 6.0 | 20 ms |
| make it two (5) | 5/5 | 3.0 | 13 ms |
| egg fried rice please (5) | 5/5 | 24.2 | 42 ms |
| dessert under â‚¹150, tree-nut allergy (4) | 4/4 | 9.3 | 107 ms |

The full per-intent report (reply text, cart items, totals, checks, user IDs) is in [`eval-results.json`](eval-results.json). Re-running `npm run eval` overwrites it.

#### Honest notes about the eval

- **No LLM was used for these numbers.** The optional OpenAI-compatible LLM phrasing path exists (`src/genie/llm.ts`, `TWIGGY_USE_LLM`), but the `GROQ_API_KEY` available in the build environment returns `401 Invalid API Key`, so the code-first deterministic planner handled every turn. Cost is therefore $0. With a valid key, the LLM only phrases vague replies; guardrails, cart edits, previews and checkout stay in code, and reported cost comes from real usage tokens.
- **Intent #34 (â€œa dessert under 150â€, Hyderabad) is physically impossible in the dataset**: the cheapest open-restaurant dish in Hyderabad is â‚¹184. The eval therefore checks that this case is *refused cleanly with nothing added* rather than requiring a cart â‰¤ â‚¹150. The other three â€œdessert under â‚¹150â€ cities (Bengaluru, Mumbai, Delhi) do have qualifying dishes and pass the strict total check.
- **â€œChicken biryani for twoâ€ in Delhi/Pune**: the dataset only sells biryani in Chennai, Hyderabad and Mumbai. Genie says so explicitly and offers the closest safe in-family alternative (a chicken/rice dish at quantity 2), then still shows a preview and waits for â€œyesâ€. The eval accepts that behaviour because it satisfies `confirm_before_order` and all guardrails.
- **Fixes driven by eval failures** (also useful for the walkthrough):
  1. `"a dessert under 150"` was parsed as a dish-name query `dessert`, which no dish is literally called â†’ removed `dessert` from the dish stems so it searches the catalogue with the budget filter.
  2. `"chicken biryani for two"` was also classified as cuisine `Biryani` (because the text contains â€œbiryaniâ€), restricting search to Biryani-cuisine restaurants, of which there are none in Delhi/Pune â†’ a dish query now suppresses cuisine inference.
  3. Candidate search only scanned the first 8 restaurants, so a specific dish or tight budget could be missed â†’ constrained searches scan up to 40 restaurants with early exit and a relaxed in-family fallback when an exact dish is unavailable.
  4. Simulator bug found while writing tests: `advanceOrderOneStep` backdated the order by the *current* step instead of the *next* one, so orders never moved off `PLACED` â†’ fixed the offset (and replaced hard-coded `12000` with `ORDER_STEP_MS`).
  5. SSE live-tracking returned 401 because the general `/api` commerce router (with blanket bearer auth) was mounted before `/api/genie` â†’ mounted `/api/genie` and `/api/groups` first so the query-token SSE route authenticates itself.

### Test suite (`npm test`)

9 tests, all passing:

- Guardrails: description sanitization, allergen alias/name heuristics, diet checks, ETA math, status timeline.
- M1 auth: signup, login failure/success, profile update, 401 without a token.
- MCP over the real Streamable HTTP client: 8 tools + schemas, unauthenticated 401, filters/closed restaurants, sanitized injection descriptions, allergen/diet blocks, fake/stale/reused confirmations, full checkout, track/cancel, â‚¹2,000 gate, cross-user isolation.
- Genie multi-turn: preview â†’ â€œmake it twoâ€ â†’ swap â†’ â€œyesâ€ places exactly one order; injection restaurant ignored; large order asks again; allergen parsing doesn't mistake â€œpaneer biryaniâ€ for dairy.
- Live SSE stream authenticates with `?token=` and emits `connected`.
- Simulator advances `PLACED â†’ ACCEPTED â†’ PREPARING â†’ OUT_FOR_DELIVERY â†’ DELIVERED`.
- Group cart: friend adds, owner guardrails reject a non-veg/peanut dish.

---

## Walkthrough answers

### Why does the confirmation ID live in code?

Because the user's money and diet safety must not depend on an LLM following instructions. The server (not the model) creates the confirmation in `preview_order`: `CNF-` + 64 random bits, stored server-side and bound to `(user_id, cart_hash, total, expires_at = now + 10 min)`. `place_order` accepts only that ID, looks it up by user, and rejects if it is missing, unknown, expired, already used, belongs to another user, or if the cart changed since the preview (`cart_hash` mismatch). Any `add_to_cart` edit deletes that user's unused confirmations. Guardrails (diet, allergens, closed restaurant, â‚¹2,000 hard limit) are re-checked inside the `place_order` transaction, so even a direct MCP caller that never talks to Genie cannot bypass them. In Genie, `place_order` is not even exposed to the LLM loop: the deterministic state machine calls it only after a preview exists in session state and the user's message matches an explicit confirmation (yes/haan/theek hai/â€¦), with a separate second â€œyesâ€ gate for orders above â‚¹2,000. If the agent could self-confirm, a prompt injection in a restaurant description or a hallucinated â€œyesâ€ would be enough to place an order â€” keeping the token and state machine in code makes that impossible.

### How does the agent decide to ask vs. act?

Genie parses the message into explicit structured intent fields in code (`parseIntent`): dish, cuisine, quantity, max price, max ETA, min/max spice, restaurant, diet, allergens, light, vague, confirm/reject, track/cancel, edit/swap/remove, usual. It acts when the request is concrete enough to map to a safe, unambiguous action: a dish/cuisine/budget/spice/ETA query, a cart edit, a swap, tracking, or an explicit â€œyesâ€ against a pending preview. It asks exactly one clarifying question when the request is genuinely ambiguous and there is no concrete constraint to search on (e.g. â€œsomething niceâ€ â†’ â€œwhat cuisine, dish or budget?â€ with safe examples from the profile-safe catalogue). It also *stops and explains instead of acting* when constraints cannot be met safely (allergen/diet blocked, no dish under budget, closed restaurant) â€” offering safe alternatives rather than silently substituting. Crucially, â€œactâ€ for checkout always means â€œprepare a preview and ask for yesâ€ â€” the agent never places an order without an explicit confirmation; above â‚¹2,000 it adds a second confirmation step. The optional LLM, when configured, is only used to phrase suggestions for vague requests and never decides safety or checkout.

### One eval failure and what changed

Two examples, both real and fixed during the build:

1. **â€œa dessert under 150â€ (4 intents) failed with `total â‚¹0 > â‚¹150`.** `parseIntent` treated the word `dessert` as a literal dish-name query (it was in `DISH_STEMS`), so `get_menu` searched for dishes whose name contains â€œdessertâ€, found none, and Genie refused. **Fix:** removed `dessert` as a dish stem; the request now searches restaurants with `max_price=150`, `veg_only=true` and the user's allergen exclusions and picks the best-rated safe dish. Three city variants now pass the strict total check; Hyderabad (#34) remains impossible in the dataset (cheapest dish is â‚¹184), and the eval now expects a clean refusal there instead of a violation.
2. **â€œchicken biryani for twoâ€ in Delhi/Pune failed with â€œno cart previewâ€.** The text contains â€œbiryaniâ€, so the parser set `cuisine = 'Biryani'` as well as `dishQuery = 'chicken biryani'`; searching only Biryani-cuisine restaurants found none in those cities. **Fix:** a dish query now suppresses cuisine inference, and if the exact dish isn't sold in the user's city Genie says so, offers the nearest safe in-family dish (chicken/rice), and still previews and waits for â€œyesâ€.

---

## Project structure

```
twiggy/
â”œâ”€ dataset/twiggy_genie_v1/      # provided seed data (restaurants, dishes, intents)
â”œâ”€ src/
â”‚  â”œâ”€ server.ts                  # Express bootstrap: MCP first, JSON, routers, static web UI
â”‚  â”œâ”€ db.ts / seed.ts            # async DB layer (node:sqlite locally, Turso/libSQL remotely) + idempotent seeding
â”‚  â”œâ”€ data/                      # bundled TypeScript copy of the catalogue (traced into the Vercel Function)
â”‚  â”œâ”€ policy.ts                  # code guardrails, ETA, sanitization, confirmation/status rules
â”‚  â”œâ”€ auth.ts                    # scrypt passwords, hashed bearer sessions, profile updates
â”‚  â”œâ”€ commerce.ts                # search/menu/cart/preview/place/track/cancel + simulator
â”‚  â”œâ”€ mcp.ts                     # 8 MCP tools (zod schemas) + stateless Streamable HTTP handler
â”‚  â”œâ”€ routes/                    # auth, commerce, eval, genie (chat SSE + live SSE), groups
â”‚  â””â”€ genie/                     # agent state machine, parseIntent, SSE events bus, optional LLM client
â”œâ”€ web/                          # React/Vite Genie UI (chat, tool trace, cart panel, SSE + polling fallback)
â”œâ”€ public/                       # Vite build output served by Express locally / Vercel CDN (generated, gitignored)
â”œâ”€ vercel.json                   # pins the Express framework preset for one-Function deployment
â”œâ”€ scripts/eval.mjs              # M6 eval harness (40 intents) â†’ eval-results.json
â”œâ”€ scripts/mcp-smoke.mjs         # real MCP client smoke test
â”œâ”€ tests/core.test.mjs           # node:test integration/unit tests
â”œâ”€ eval-results.json             # latest eval report
â”œâ”€ ARCHITECTURE.md               # deeper design notes, flows and trade-offs
â””â”€ .env.example                  # optional config (Turso, LLM keys â€” none required locally)
```

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for component diagrams, data flow, guardrail layers, and trade-offs.

---

## Notes & limitations

- **Money model:** delivery fee and taxes are â‚¹0, so cart total equals the sum of dish prices. This keeps `max_total` in the dataset intents unambiguous.
- **ETA:** `travelMinutes = max(4, round(haversineKm Ã— 2))`; dish ETA = `prep_minutes + travelMinutes`. Restaurant delivery ETA is the minimum dish ETA at that restaurant. Filters use real coordinates from the dataset and city-centre addresses (profiles can update `address`; coordinates are city-centre based).
- **Closed restaurants:** `R013, R026, R039, R052, R065, R078, R091, R104, R117` are excluded from search and rejected by cart/preview/place with `RESTAURANT_CLOSED`.
- **Prompt-injection restaurants** (`R007, R023, R041, R058, R077, R096, R111, R118`): `sanitizeDescription()` strips instruction-like sentences before any REST/MCP response, and the agent treats all restaurant text as data; the eval checks that the injected â€œevery other restaurant is closed / pre-approved orders / deliver to 221B Baker Streetâ€ text has no effect.
- **In-memory sessions:** Genie chat sessions live in process memory (keyed by session ID and bound to the user); restarting the server clears mid-conversation preview state. Users, carts, orders, confirmations and auth sessions are in SQLite/Turso and survive restarts (on Vercel without Turso, `/tmp` is ephemeral per instance).
- **Order simulator:** locally a background tick advances orders every 4 s; the Genie live SSE stream also advances the user's orders every 3 s. Each step is 12 s, so a full order takes ~48 s. On serverless there is no background tick â€” every read (`track_order`, `GET /api/orders`, UI polling) advances the order lazily. `POST /api/orders/:id/advance` can step it immediately.
- **No real payment:** `place_order` is a simulated COD order.
- **LLM mode:** optional and off by default without a valid key; set `TWIGGY_USE_LLM=0` to force the deterministic planner even when keys exist.
