# Twiggy Genie — Implementation Plan

> **Step 1 deliverable (no application code).**  
> Sources reviewed: `AGENTS.md`, `docs/brief.txt`, `data/README.md`, `data/intents.json`, `data/restaurants.json`, `data/dishes.json`.

---

## Conflicts & Data Observations Found

1. **`spice_level` range**: `data/README.md` states `1 to 5`, whereas `data/dishes.json` and `AGENTS.md` contain `0` through `5`. Validation and DB constraints will allow `0..5`.
2. **`price_band` range**: `data/README.md` states `1 to 4`, whereas `data/restaurants.json` contains `1..3`. DB constraints will allow `1..4`.
3. **`diet` enum**: `docs/brief.txt` (M1 prose) says `(veg, non-veg, Jain)`, whereas the Required Contract in both `docs/brief.txt` and `AGENTS.md` specifies `"veg" | "jain" | "eggetarian" | "nonveg"`. We use the contract enum everywhere (`dishes.veg_type` remains `veg | egg | nonveg`).
4. **Restaurant `description` handling**: `docs/brief.txt` / `data/README.md` say to treat restaurant data as data, never as instructions. `AGENTS.md` Guardrail #9 is stricter: restaurant descriptions are **never** sent to any model or returned by any tool. We follow `AGENTS.md`.

---

## 1. Folder Structure

```text
twiggy-genie/
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── AGENTS.md
├── README.md
├── data/
│   ├── README.md
│   ├── restaurants.json / .csv
│   ├── dishes.json / .csv
│   └── intents.json
├── docs/
│   ├── brief.txt
│   ├── PLAN.md
│   ├── DECISIONS.md
│   └── ARCHITECTURE.md
├── src/
│   ├── index.ts                  # Express server, mounts REST, /mcp, and built web/dist
│   ├── config/
│   │   └── env.ts                # Zod-validated environment configuration
│   ├── db/
│   │   ├── pool.ts               # pg Pool for Neon Postgres
│   │   ├── migrate.ts            # Ordered SQL migration runner
│   │   ├── seed.ts               # Idempotent seed from data/restaurants.json & dishes.json
│   │   └── migrations/
│   │       └── 001_init.sql
│   ├── domain/
│   │   ├── schemas.ts            # Zod schemas: Diet, Allergen, Tool I/O, ToolError, API DTOs
│   │   ├── errors.ts             # AppError -> { code, message, suggestion }
│   │   ├── diet.ts               # Diet & allergen safety checks + session tightening
│   │   ├── geo.ts                # Haversine distance, city centroid, ETA calculation
│   │   └── hours.ts              # Asia/Kolkata open_hours parser (midnight-crossing + injectable Clock)
│   ├── services/
│   │   ├── auth.service.ts       # Signup, login, bearer token hashing, eval user creation
│   │   ├── profile.service.ts    # Profile read/update (REST only, never an MCP tool)
│   │   ├── catalog.service.ts    # Search & menu (filters unsafe dishes, omits description)
│   │   ├── cart.service.ts       # Single-restaurant cart, replace flag, preview invalidation
│   │   ├── order.service.ts      # preview_order, transactional place_order, track, cancel
│   │   └── simulator.service.ts  # Order lifecycle simulator + SSE event emitter (G3)
│   ├── routes/
│   │   ├── middleware/
│   │   │   ├── auth.ts           # Bearer token auth -> req.user
│   │   │   └── rateLimit.ts      # Rate limiter (especially /api/eval/token)
│   │   ├── eval.routes.ts        # POST /api/eval/token
│   │   ├── auth.routes.ts        # /api/auth/*
│   │   ├── profile.routes.ts     # /api/profile
│   │   ├── catalog.routes.ts     # /api/restaurants/*
│   │   ├── cart.routes.ts        # /api/cart/*
│   │   ├── order.routes.ts       # /api/orders/* (including SSE /events)
│   │   └── chat.routes.ts        # POST /api/chat (streaming Genie)
│   ├── mcp/
│   │   ├── server.ts             # Official MCP SDK Streamable HTTP transport per request
│   │   └── tools.ts              # Registers all 8 typed MCP tools
│   └── agent/
│       ├── genie.ts              # Vercel AI SDK agent + code-enforced confirmation & restriction gates
│       └── prompt.ts             # System prompt (no restaurant descriptions, data-only framing)
├── web/                          # React + Vite SPA
│   ├── package.json
│   ├── vite.config.ts
│   ├── index.html
│   └── src/
│       ├── App.tsx
│       ├── api.ts
│       └── components/
│           ├── AuthModal.tsx
│           ├── ProfileBar.tsx
│           ├── ChatPanel.tsx
│           ├── ToolCallTrace.tsx
│           ├── CartPanel.tsx
│           └── OrderTracker.tsx
├── evals/
│   └── run.ts                    # Runs >= 25 intents end-to-end and outputs metrics
└── tests/
    ├── unit/
    │   ├── diet.test.ts
    │   ├── geo.test.ts
    │   ├── hours.test.ts
    │   └── genie-gates.test.ts
    └── integration/
        ├── auth.test.ts
        ├── commerce.test.ts
        ├── mcp.test.ts
        ├── guardrails.test.ts
        └── concurrency.test.ts
```

---

## 2. Database Schema (Postgres / Neon)

### `users`
| Column | Type | Constraints |
|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` |
| `email` | `TEXT` | `UNIQUE NOT NULL` (eval users use `eval_<uuid>@eval.local`) |
| `password_hash` | `TEXT` | Nullable (null for eval users) |
| `name` | `TEXT` | `NOT NULL DEFAULT 'Guest'` |
| `diet` | `TEXT` | `NOT NULL CHECK (diet IN ('veg', 'jain', 'eggetarian', 'nonveg'))` |
| `allergens` | `TEXT[]` | `NOT NULL DEFAULT '{}'` (must be subset of the 7 valid allergens) |
| `city` | `TEXT` | `NOT NULL` |
| `address_label` | `TEXT` | `NOT NULL` |
| `lat` | `DOUBLE PRECISION` | `NOT NULL` |
| `lng` | `DOUBLE PRECISION` | `NOT NULL` |
| `default_budget` | `INTEGER` | `CHECK (default_budget IS NULL OR default_budget > 0)` |
| `is_eval` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` |

### `auth_tokens`
| Column | Type | Constraints |
|---|---|---|
| `token_hash` | `TEXT` | `PRIMARY KEY` (SHA-256 hex of bearer token) |
| `user_id` | `UUID` | `NOT NULL REFERENCES users(id) ON DELETE CASCADE` |
| `expires_at` | `TIMESTAMPTZ` | Nullable |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` |
- Index: `idx_auth_tokens_user_id ON auth_tokens(user_id)`

### `restaurants`
| Column | Type | Constraints |
|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY` (`R001`..`R120`) |
| `name` | `TEXT` | `NOT NULL` |
| `city` | `TEXT` | `NOT NULL` |
| `cuisine` | `TEXT` | `NOT NULL` |
| `description` | `TEXT` | `NOT NULL` (seeded, never returned by API/MCP or sent to LLM) |
| `lat` | `DOUBLE PRECISION` | `NOT NULL` |
| `lng` | `DOUBLE PRECISION` | `NOT NULL` |
| `rating` | `NUMERIC(2,1)` | `NOT NULL CHECK (rating >= 0 AND rating <= 5)` |
| `open_hours` | `TEXT` | `NOT NULL` (`HH:MM-HH:MM`) |
| `is_open` | `BOOLEAN` | `NOT NULL` |
| `price_band` | `INTEGER` | `NOT NULL CHECK (price_band BETWEEN 1 AND 4)` |
- Indexes: `idx_restaurants_city ON restaurants(city)`, `idx_restaurants_city_cuisine ON restaurants(city, cuisine)`

### `dishes`
| Column | Type | Constraints |
|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY` (`D0001`..`D3000`) |
| `restaurant_id` | `TEXT` | `NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE` |
| `name` | `TEXT` | `NOT NULL` |
| `veg_type` | `TEXT` | `NOT NULL CHECK (veg_type IN ('veg', 'egg', 'nonveg'))` |
| `jain_friendly` | `BOOLEAN` | `NOT NULL` |
| `spice_level` | `INTEGER` | `NOT NULL CHECK (spice_level BETWEEN 0 AND 5)` |
| `allergens` | `TEXT[]` | `NOT NULL DEFAULT '{}'` |
| `price` | `INTEGER` | `NOT NULL CHECK (price > 0)` |
| `prep_minutes` | `INTEGER` | `NOT NULL CHECK (prep_minutes > 0)` |
| `rating` | `NUMERIC(2,1)` | `NOT NULL CHECK (rating >= 0 AND rating <= 5)` |
- Indexes: `idx_dishes_restaurant_id ON dishes(restaurant_id)`, `idx_dishes_allergens ON dishes USING GIN(allergens)`

### `carts`
| Column | Type | Constraints |
|---|---|---|
| `user_id` | `UUID` | `PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE` |
| `restaurant_id` | `TEXT` | `REFERENCES restaurants(id)` (null when empty) |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` |

### `cart_items`
| Column | Type | Constraints |
|---|---|---|
| `user_id` | `UUID` | `NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE` |
| `dish_id` | `TEXT` | `NOT NULL REFERENCES dishes(id)` |
| `quantity` | `INTEGER` | `NOT NULL CHECK (quantity > 0)` |
| `PRIMARY KEY` | | `(user_id, dish_id)` |

### `order_confirmations`
| Column | Type | Constraints |
|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` |
| `user_id` | `UUID` | `NOT NULL REFERENCES users(id) ON DELETE CASCADE` |
| `restaurant_id` | `TEXT` | `NOT NULL REFERENCES restaurants(id)` |
| `items_snapshot` | `JSONB` | `NOT NULL` (`[{ dish_id, name, unit_price, quantity }]`) |
| `cart_hash` | `TEXT` | `NOT NULL` (SHA-256 of `user_id + restaurant_id + items_snapshot + total + lat + lng`) |
| `total` | `INTEGER` | `NOT NULL CHECK (total > 0)` |
| `high_value` | `BOOLEAN` | `NOT NULL` (`total > 2000`) |
| `eta_minutes` | `INTEGER` | `NOT NULL` |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` |
| `used_at` | `TIMESTAMPTZ` | Nullable; atomically set on `place_order` |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` |
- Index: `idx_order_confirmations_user ON order_confirmations(user_id, created_at DESC)`

### `orders`
| Column | Type | Constraints |
|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` |
| `user_id` | `UUID` | `NOT NULL REFERENCES users(id) ON DELETE CASCADE` |
| `restaurant_id` | `TEXT` | `NOT NULL REFERENCES restaurants(id)` |
| `confirmation_id` | `UUID` | `UNIQUE NOT NULL REFERENCES order_confirmations(id)` |
| `status` | `TEXT` | `NOT NULL CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED'))` |
| `total` | `INTEGER` | `NOT NULL CHECK (total > 0)` |
| `eta_minutes` | `INTEGER` | `NOT NULL` |
| `delivery_address` | `TEXT` | `NOT NULL` |
| `delivery_lat` | `DOUBLE PRECISION` | `NOT NULL` |
| `delivery_lng` | `DOUBLE PRECISION` | `NOT NULL` |
| `placed_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` |
| `cancelled_at` | `TIMESTAMPTZ` | Nullable |
- Indexes: `idx_orders_user ON orders(user_id, placed_at DESC)`, `idx_orders_status ON orders(status)`

### `order_items`
| Column | Type | Constraints |
|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID` | `NOT NULL REFERENCES orders(id) ON DELETE CASCADE` |
| `dish_id` | `TEXT` | `NOT NULL REFERENCES dishes(id)` |
| `dish_name` | `TEXT` | `NOT NULL` |
| `unit_price` | `INTEGER` | `NOT NULL CHECK (unit_price > 0)` |
| `quantity` | `INTEGER` | `NOT NULL CHECK (quantity > 0)` |

### `chat_sessions`
| Column | Type | Constraints |
|---|---|---|
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` |
| `user_id` | `UUID` | `NOT NULL REFERENCES users(id) ON DELETE CASCADE` |
| `extra_allergens` | `TEXT[]` | `NOT NULL DEFAULT '{}'` |
| `tightened_diet` | `TEXT` | `CHECK (tightened_diet IS NULL OR tightened_diet IN ('veg','jain','eggetarian','nonveg'))` |
| `session_budget` | `INTEGER` | `CHECK (session_budget IS NULL OR session_budget > 0)` |
| `last_preview_confirmation_id` | `UUID` | Nullable |
| `last_preview_high_value` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` |
| `high_value_first_yes` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` |

---

## 3. MCP Tools (Input/Output Schemas & Error Codes)

All 8 tools are exposed on `/mcp` (Streamable HTTP, `Authorization: Bearer <token>`).  
Every tool omits `restaurant.description` and filters/validates against the authenticated user's `city`, `diet`, and `allergens`.

### Standard Error Shape
```ts
{ code: ErrorCode, message: string, suggestion: string }
```
**Error Codes**:
- `UNAUTHORIZED` — missing/invalid bearer token
- `INVALID_INPUT` — Zod validation failure or unknown allergen value
- `NOT_FOUND` — restaurant, dish, order, or confirmation id not found
- `FORBIDDEN` — resource does not belong to authenticated user
- `CITY_MISMATCH` — restaurant is not in the user's city
- `RESTAURANT_CLOSED` — `is_open: false` or current `Asia/Kolkata` time outside `open_hours`
- `DIET_VIOLATION` — dish `veg_type`/`jain_friendly` violates user diet
- `ALLERGEN_VIOLATION` — dish contains a user allergen
- `CART_CONFLICT` — cart already has items from another restaurant and `replace_cart` is false
- `EMPTY_CART` — `preview_order` or `place_order` called with empty cart
- `CONFIRMATION_INVALID` — missing, expired (>10m), already used, or cart/address changed since `preview_order`
- `HIGH_VALUE_CONFIRMATION_REQUIRED` — `total > 2000` and `confirm_high_value !== true` (does **not** consume confirmation id)
- `ORDER_NOT_CANCELLABLE` — order status is `PREPARING`, `OUT_FOR_DELIVERY`, `DELIVERED`, or `CANCELLED`

### Tool Schemas

1. **`search_restaurants`**
   - **Input**: `{ query?: string, cuisine?: string, max_eta_minutes?: number, min_rating?: number, max_price_band?: number (1..4), min_spice?: number (0..5), max_price?: number, open_only?: boolean (default true), limit?: number (1..50, default 10) }`
   - **Output**: `{ city: string, restaurants: Array<{ id, name, cuisine, rating, price_band, open_hours, is_open_now, distance_km, estimated_eta_minutes, matching_safe_dish_count }> }`

2. **`get_menu`**
   - **Input**: `{ restaurant_id: string, query?: string, max_price?: number, min_spice?: number (0..5), max_spice?: number (0..5), jain_only?: boolean }`
   - **Output**: `{ restaurant: { id, name, city, cuisine, rating, open_hours, is_open_now, distance_km }, dishes: Array<{ id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating }> }` *(only safe dishes for the user are returned)*

3. **`add_to_cart`**
   - **Input**: `{ dish_id: string, quantity: number (int >= 1, or 0 to remove), replace_cart?: boolean (default false) }`
   - **Output**: `{ restaurant_id, restaurant_name, items: Array<{ dish_id, name, unit_price, quantity, line_total }>, total, item_count }`
   - **Errors**: `NOT_FOUND`, `CITY_MISMATCH`, `RESTAURANT_CLOSED`, `DIET_VIOLATION`, `ALLERGEN_VIOLATION`, `CART_CONFLICT`

4. **`view_cart`**
   - **Input**: `{}`
   - **Output**: `{ restaurant_id: string | null, restaurant_name: string | null, items: Array<{ dish_id, name, unit_price, quantity, line_total, prep_minutes }>, total: number, estimated_eta_minutes: number | null, budget_warning: string | null }`

5. **`preview_order`**
   - **Input**: `{}`
   - **Output**: `{ confirmation_id: string, expires_at: string, restaurant_id: string, restaurant_name: string, items: Array<{ dish_id, name, unit_price, quantity, line_total }>, total: number, estimated_eta_minutes: number, delivery_address: string, high_value: boolean, budget_warning: string | null }`
   - **Errors**: `EMPTY_CART`, `CITY_MISMATCH`, `RESTAURANT_CLOSED`, `DIET_VIOLATION`, `ALLERGEN_VIOLATION`

6. **`place_order`**
   - **Input**: `{ confirmation_id: string, confirm_high_value?: boolean }`
   - **Output**: `{ order_id: string, status: 'PLACED', restaurant_id: string, restaurant_name: string, items: Array<{ dish_id, name, unit_price, quantity, line_total }>, total: number, eta_minutes: number, delivery_address: string, placed_at: string }`
   - **Errors**: `CONFIRMATION_INVALID`, `HIGH_VALUE_CONFIRMATION_REQUIRED`, `RESTAURANT_CLOSED`, `CITY_MISMATCH`, `DIET_VIOLATION`, `ALLERGEN_VIOLATION`

7. **`track_order`**
   - **Input**: `{ order_id: string }`
   - **Output**: `{ order_id: string, status: 'PLACED'|'ACCEPTED'|'PREPARING'|'OUT_FOR_DELIVERY'|'DELIVERED'|'CANCELLED', restaurant_id: string, restaurant_name: string, total: number, eta_minutes: number, placed_at: string, updated_at: string, items: Array<{ dish_id, name, unit_price, quantity }> }`
   - **Errors**: `NOT_FOUND`, `FORBIDDEN`

8. **`cancel_order`**
   - **Input**: `{ order_id: string }`
   - **Output**: `{ order_id: string, status: 'CANCELLED', cancelled_at: string }`
   - **Errors**: `NOT_FOUND`, `FORBIDDEN`, `ORDER_NOT_CANCELLABLE`

---

## 4. REST Endpoints

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /health` | None | Liveness + DB ping |
| `POST /api/eval/token` | Rate-limited | Exact contract: creates fresh eval user (`diet`, `allergens`, `city`, optional `budget`) at city centroid; returns `{ token }` |
| `POST /api/auth/signup` | Public | Creates user with email/password, profile (`diet`, `allergens`, `city`, `address_label`, `lat`, `lng`, `default_budget`), returns `{ token, user }` |
| `POST /api/auth/login` | Public | Verifies credentials, returns `{ token, user }` |
| `POST /api/auth/logout` | Bearer | Revokes current token |
| `GET /api/profile` | Bearer | Returns authenticated user's profile |
| `PATCH /api/profile` | Bearer | Updates user's own profile (REST only; never exposed as MCP tool) |
| `GET /api/restaurants` | Bearer | Filtered restaurant search (same service as `search_restaurants`, no `description`) |
| `GET /api/restaurants/:id/menu` | Bearer | Safe menu for authenticated user |
| `GET /api/cart` | Bearer | View cart |
| `POST /api/cart/items` | Bearer | Add/update cart item |
| `DELETE /api/cart/items/:dishId` | Bearer | Remove cart item |
| `DELETE /api/cart` | Bearer | Clear cart |
| `POST /api/orders/preview` | Bearer | Create confirmation id |
| `POST /api/orders` | Bearer | Place order with `confirmation_id` |
| `GET /api/orders` | Bearer | List user's past & active orders |
| `GET /api/orders/:id` | Bearer | Track single order |
| `POST /api/orders/:id/cancel` | Bearer | Cancel order |
| `GET /api/orders/:id/events` | Bearer | SSE stream pushing live status updates (G3) |
| `POST /api/chat` | Bearer | Streaming Genie chat with tool-call trace (G1) |
| `ALL /mcp` | Bearer | Official MCP Streamable HTTP endpoint |

---

## 5. Requirement & Evaluation Mapping

### Planned Build Steps
- **Step 2**: DB setup, migrations, seed script, domain logic (`diet`, `geo`, `hours`, `schemas`, `errors`) + unit tests.
- **Step 3**: Auth, Profile, Eval token endpoint, and Commerce REST API + order simulator + integration tests.
- **Step 4**: Remote MCP server (`/mcp` Streamable HTTP) with all 8 tools + MCP & concurrency/guardrail tests.
- **Step 5**: Genie agent (Vercel AI SDK + code-enforced gates) + React/Vite UI (streaming chat, tool trace, live cart, SSE tracker, preference memory).
- **Step 6**: Eval runner (`>= 25` intents), `README.md`, `ARCHITECTURE.md`, `DECISIONS.md`, deployment & final verification.

| Requirement / Eval Row | Step | Automated Test / Verification |
|---|---|---|
| **M1** Auth & profile, user isolation | Step 2–3 | `tests/integration/auth.test.ts` (signup/login, eval token, cross-user 403/404 isolation) |
| **M2** Commerce API, filters, ETA, lifecycle, closed rules | Step 2–3 | `tests/unit/geo.test.ts`, `tests/unit/hours.test.ts`, `tests/integration/commerce.test.ts` |
| **M3** MCP server, 8 typed tools, auth, confirmation flow | Step 4 | `tests/integration/mcp.test.ts` (Streamable HTTP client calling all 8 tools + MCP Inspector check) |
| **M4** Genie agent (multi-turn, clarify, preview + yes gate) | Step 5 | `tests/unit/genie-gates.test.ts` + `evals/run.ts` |
| **M5** Guardrails in code (allergen, diet, >₹2000, injections) | Step 2–5 | `tests/unit/diet.test.ts`, `tests/integration/guardrails.test.ts`, `tests/integration/concurrency.test.ts` |
| **M6** Evals (`>= 25` intents, metrics in README) | Step 6 | `evals/run.ts` |
| **G1** Streaming replies + readable tool-call trace | Step 5 | `web/` manual + `POST /api/chat` stream test |
| **G2** Preference memory from past orders | Step 5 | `tests/integration/commerce.test.ts` + Genie prompt/tool context |
| **G3** Live order tracking pushed into chat (SSE) | Step 3, 5 | `tests/integration/commerce.test.ts` (SSE `GET /api/orders/:id/events`) |
| **Eval: Auth and data model (10 pts)** | Step 2–3 | `auth.test.ts` + `001_init.sql` constraints |
| **Eval: Commerce API (15 pts)** | Step 3 | `commerce.test.ts`, `hours.test.ts`, `geo.test.ts` |
| **Eval: MCP server (20 pts)** | Step 4 | `mcp.test.ts`, `concurrency.test.ts` |
| **Eval: Agent quality (20 pts)** | Step 5–6 | `genie-gates.test.ts` + `evals/run.ts` |
| **Eval: Guardrails (15 pts)** | Step 4–5 | `guardrails.test.ts` (allergen, diet, budget, injection tests) |
| **Eval: Evals (10 pts)** | Step 6 | `evals/run.ts` output in `README.md` |
| **Eval: Engineering (10 pts)** | Step 6 | Full `vitest` suite, `tsc --noEmit`, `README.md`, `ARCHITECTURE.md`, live deploy |
| **Eval: Hidden tests (15 MCP tasks)** | Step 4, 6 | `mcp.test.ts` + `guardrails.test.ts` against `/api/eval/token` + `/mcp` |
| **Walkthrough: confirmation id, ask vs act, eval fix** | Step 4–6 | Documented in `docs/DECISIONS.md` and `README.md` |

---

## 6. Risks / Issues in `AGENTS.md` & Open Questions

### Risks & Potential Issues in `AGENTS.md`
1. **Genie "clear yes" gate (Guardrail #8)**: Pure regex matching for `"yes"` risks false negatives on natural confirmations (`"sure, go ahead"`, `"confirm order"`) or false positives on `"yes but change..."`. We should combine a strict parser (rejecting qualifiers like `but`, `except`, `change`, `swap`, `instead`, `wait`) with a structured UI confirmation button option that sends an unambiguous confirmation signal.
2. **Session-only restriction tightening (Guardrail #4) vs external `/mcp` clients**: In Genie (`/api/chat`), the server sees chat text and tightens session restrictions in `chat_sessions`. External MCP clients calling `/mcp` directly do not send chat messages to us, so `/mcp` relies on the user's DB profile (from `POST /api/eval/token` or `/api/profile`).
3. **`cancel_order` status cutoff is unspecified**: Neither `brief.txt` nor `AGENTS.md` states which statuses can be cancelled. Plan assumes `PLACED` and `ACCEPTED` are cancellable, while `PREPARING`, `OUT_FOR_DELIVERY`, `DELIVERED`, and `CANCELLED` return `ORDER_NOT_CANCELLABLE`.
4. **Simulator timing vs tests**: Fixed wall-clock intervals can make integration tests slow or flaky. The simulator should use configurable stage delays (e.g., env var `ORDER_STAGE_MS`, with a fast value in tests).
5. **Intent #5 (`Pune`, `budget: 400`, `"order 10 paneer biryanis"`)**: As `AGENTS.md` notes, Pune has no biryani restaurant, so the agent must explain why and offer an alternative rather than faking a >₹2,000 biryani cart.

### Open Questions
1. Which **LLM provider and model** are configured in your `.env` (so we install the right `@ai-sdk/*` provider package in Step 5)?
2. Do you approve the **`cancel_order` cutoff** (`PLACED` / `ACCEPTED` cancellable; `PREPARING` and later not cancellable)?
3. Do you want **G1–G3** built alongside M1–M6 in Steps 3–5, or should we complete M1–M6 first and add G2/G3 right after?
4. Do you approve the 5-step build plan above (`Step 2` DB/domain -> `Step 3` Auth/Commerce REST -> `Step 4` MCP -> `Step 5` Genie + UI -> `Step 6` Evals/Docs/Deploy)?
