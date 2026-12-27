# Twiggy Genie — Design Decisions

1. **Diet mapping**: `veg` allows `veg_type = 'veg'`; `jain` allows `veg_type = 'veg'` AND `jain_friendly = true`; `eggetarian` allows `veg` and `egg`; `nonveg` allows all (`veg`, `egg`, `nonveg`).
2. **Allergen validation**: Only the 7 dataset allergens (`peanut`, `tree_nut`, `dairy`, `gluten`, `soy`, `egg`, `shellfish`) are accepted. Unknown values are rejected with `INVALID_INPUT` (`400`), never ignored.
3. **Eval user location**: `POST /api/eval/token` places the eval user at the arithmetic centroid `(AVG(lat), AVG(lng))` of the 20 restaurants in their requested city.
4. **ETA calculation**: `Math.ceil(max_prep_minutes + (haversine_km / DELIVERY_SPEED_KMH) * 60)` where `DELIVERY_SPEED_KMH` defaults to `20`. For restaurant search (before a cart exists), `min(prep_minutes)` across matching safe dishes is used as the restaurant's prep baseline.
5. **Open hours & midnight crossing**: Open means `is_open === true` AND current `Asia/Kolkata` time is inside `open_hours`. When `end <= start` (e.g. `18:00-02:00`), the window spans `[start, 24:00)` or `[00:00, end)`. Clock is injectable for deterministic tests.
6. **Single-restaurant cart**: A user's cart is bound to one `restaurant_id`. Adding a dish from a different restaurant returns `409 CART_CONFLICT` unless `replace_cart: true` is passed.
7. **City scoping**: Orders and cart additions are restricted to restaurants in the user's `city` (`CITY_MISMATCH`).
8. **Totals**: `SUM(unit_price * quantity)` in integer rupees; no fees or tax.
9. **Token storage**: Both user auth tokens and eval tokens are 32-byte random hex strings; only their SHA-256 hashes are persisted in `auth_tokens`.
10. **Order simulator & cancellation**: The simulator advances active orders (`PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED`) based on `orders.updated_at` and `ORDER_STAGE_MS`, so in-flight orders automatically resume after a server restart. Cancellation is allowed only in `PLACED` or `ACCEPTED`.
11. **Dataset ranges**: `spice_level` allows `0..5` (matching `dishes.json` and `AGENTS.md` over `data/README.md`'s `1..5`) and `price_band` allows `1..4`.
12. **Restaurant descriptions**: Seeded in `restaurants.description` but never selected or returned by any REST endpoint, MCP tool, or LLM prompt.
13. **Search matching**: query words must appear in the dish name or cuisine. Restaurant names match only when the words are not food anywhere in the catalogue ("Biryani Express 31" sells desserts).
14. **Empty search results** carry `no_match` (reason, cheapest price, cities) computed in code, so the agent does not guess why.
15. **Chat budget**: the latest amount the user states replaces the earlier one (before: only ever lowered). Diet and allergies still only tighten. The server rejects cart increases and orders above it.
16. **Confirmation window in chat**: a preview can be confirmed only by the very next message (two yeses above ₹2,000).
17. **Chat memory**: the previous turn's tool calls and results are stored per session, because the browser only sends text.
