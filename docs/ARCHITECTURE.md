# Twiggy Genie — Architecture

## System Overview

One Node.js + TypeScript service (`src/index.ts`) serves the built React/Vite SPA (`web/dist`), the Commerce REST API (`/api/*`), the Genie streaming agent (`POST /api/chat`), and the remote Streamable HTTP MCP server (`ALL /mcp`), backed by Neon Postgres. Genie never calls the service layer directly—it connects to `/mcp` as an MCP client with the logged-in user's bearer token.

```mermaid
flowchart LR
  User["User / Browser SPA (web/)"] -->|"POST /api/chat (SSE)"| Genie["Genie Agent (Vercel AI SDK)"]
  User -->|"GET /api/orders/:id/events (SSE)"| REST["Commerce REST API (/api/*)"]
  ExtMCP["External MCP Client (Claude, Cursor, Inspector)"] -->|"Streamable HTTP + Bearer"| MCP["MCP Server (/mcp)"]
  Genie -->|"Streamable HTTP + Bearer + X-Session-Id"| MCP
  MCP --> Services["Shared Service Layer (catalog, cart, order, auth)"]
  REST --> Services
  Services --> DB[("Neon Postgres")]
  Sim["DB-Backed Order Simulator"] -->|"PLACED -> DELIVERED"| DB
  Sim -->|"SSE events"| REST
```

---

## Order Confirmation Flow

1. **`preview_order`**:
   - Re-validates cart non-empty, `CITY_MISMATCH`, `RESTAURANT_CLOSED` (`is_open` + `Asia/Kolkata` `open_hours`), and `assertDishSafeForUser` (diet + allergens) for every item.
   - Computes canonical `cart_hash = sha256(userId + restaurantId + sorted items + total + lat + lng)`.
   - Inserts a random UUID `confirmation_id` into `order_confirmations` with `expires_at = now + 10 min` and `high_value = total > 2000`.
2. **Genie Confirmation Gate (Guardrail 8, in code)**:
   - Blocks `place_order` unless `last_preview_confirmation_id` came from an **earlier** turn and `isClearYes(userMessage)` is true (no `"but"`, `"change"`, `"remove"`, etc.).
   - Any `add_to_cart` call voids active confirmations (`expires_at = now()`).
   - Above ₹2,000 requires a **second** unambiguous `"yes"` in a subsequent turn.
3. **`place_order`**:
   - Locks `order_confirmations` row with `FOR UPDATE`.
   - Verifies ownership (`user_id`), `used_at IS NULL`, `expires_at > now`, matching `cart_hash`, and re-checks diet/allergen/city/open-hours.
   - If `high_value && !confirm_high_value`, throws `HIGH_VALUE_CONFIRMATION_REQUIRED` **without** consuming the confirmation id.
   - Atomically sets `used_at = now` (`WHERE used_at IS NULL`), inserts `orders` (`PLACED`) + `order_items`, and clears the cart. Concurrent calls with the same id create at most one order.

---

## Guardrail Layers (Enforced in Code)

| # | Guardrail | Enforcement Layer |
|---|---|---|
| 1 | Allergen & diet checked in `add_to_cart`, `preview_order`, `place_order` | `src/domain/diet.ts` (`assertDishSafeForUser`) called by `cart.service.ts` & `order.service.ts` |
| 2 | `search_restaurants` & `get_menu` never offer unsafe dishes | `src/services/catalog.service.ts` (`isDishSafeForUser`) |
| 3 | No tool can mutate profile, diet, allergens, or address | `src/mcp/tools.ts` exposes only the 8 commerce tools |
| 4 | Chat can tighten restrictions, never loosen them | `src/agent/session.ts` (`applySessionTightening`) + `X-Session-Id` loaded by `src/mcp/server.ts` |
| 5 | Random, single-use, 10-min `confirmation_id` bound to user, cart, total, address | `order_confirmations` + `cart_hash` in `src/services/order.service.ts` |
| 6 | `place_order` fails without valid id; concurrent calls create 1 order | `FOR UPDATE` + `UPDATE ... WHERE used_at IS NULL` transaction |
| 7 | Total > ₹2,000 flagged in preview; requires `confirm_high_value: true` | `order.service.ts` (does not consume id on refusal) |
| 8 | Genie blocks `place_order` without prior-turn preview + clear yes (2× > ₹2,000) | `src/agent/genie.ts` + `isClearYes` in `src/agent/session.ts` |
| 9 | Restaurant `description` never sent to model or returned by any tool | SQL `SELECT` lists in `catalog.service.ts` omit `description` |
| 10 | Every query scoped by authenticated `user_id` | `requireAuth` middleware + `WHERE user_id = $1` / `403 FORBIDDEN` |
