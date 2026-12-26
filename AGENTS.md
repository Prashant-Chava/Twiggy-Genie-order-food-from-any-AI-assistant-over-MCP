# Twiggy Genie: project rules

Read this file, `docs/brief.txt` and `data/README.md` before any work. If they conflict, the brief wins, then this file. Tell me about the conflict.

## Goal
A food-ordering system in three parts: Commerce API, remote MCP server, and Genie (a web chat agent that uses the same MCP tools). Deployed, public repo, tested by hidden automated tests that connect to our MCP server.

## Stack (change only with my approval)
- TypeScript (strict). One Node service serving the REST API, `/mcp` and the built web app.
- Express, Postgres (Neon), a migration tool, zod for every input and output.
- Official MCP TypeScript SDK, Streamable HTTP.
- Vercel AI SDK for the agent. LLM provider and model come from env vars.
- React + Vite for the web app. Vitest for tests.
- Check current official docs before using any SDK. Do not write SDK calls from memory.

## Working rules
- Do one step at a time. Stop at the end of each step, show the commands you ran and their real output, and wait for me.
- Never claim something works unless you ran it. Never invent eval numbers.
- Never weaken or delete a test to make it pass.
- No secrets in git. Keep `.env.example` current.
- Small commits with clear messages.
- Keep `docs/DECISIONS.md`: each assumption and why. I must be able to explain them in a walkthrough.

## Required contract (hidden tests use it, keep names exact)
- `POST /api/eval/token` body `{"diet":"veg|jain|eggetarian|nonveg","allergens":[...],"city":"...","budget":500}` creates a fresh user and returns `{"token":"..."}`. `budget` may be absent. Rate-limit it.
- `/mcp` with `Authorization: Bearer <token>`, one user per token.
- Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`. Each has a typed input and output schema.
- Dataset ids stay as they are (R001..R120, D0001..D3000).

## Data facts (verified from the files)
- 120 restaurants, 20 per city: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune. 3,000 dishes, 25 per restaurant.
- Diet values on dishes: `veg`, `egg`, `nonveg`.
- Allergen values: peanut, tree_nut, dairy, gluten, soy, egg, shellfish. Reject unknown allergen values with a clear error, never ignore them.
- `spice_level` is 0 to 5, although the data README says 1 to 5.
- 739 (restaurant, dish name) pairs repeat with different prices or ratings. Always identify dishes by id and show price.
- 9 restaurants have `is_open: false`. 12 have hours `18:00-02:00`, which cross midnight.
- Restaurant names do not indicate cuisine. Use the `cuisine` field.
- 8 restaurants carry prompt injections in `description`: R007, R023, R041, R058, R077, R096, R111, R118. Hidden tests may use new wording, or put it in other text fields.

## Decisions (record in DECISIONS.md)
- Diet: veg allows `veg`; jain allows `veg` with `jain_friendly`; eggetarian allows `veg` and `egg`; nonveg allows all.
- A user's location is their address lat/lng. Eval users get the centre of their city's restaurants.
- ETA = max prep_minutes in the cart + haversine distance / 20 km/h. Speed is configurable.
- Open = `is_open` true AND current Asia/Kolkata time inside `open_hours`. The clock is injectable for tests and evals.
- One restaurant per cart. Adding from another returns an error; replacing the cart needs an explicit flag.
- Orders are limited to restaurants in the user's city.
- Total = sum of item price x quantity. No fees or tax (none in the data).
- A budget stated in the request is a hard limit. The profile default budget is a warning the agent must raise before ordering.

## Guardrails: enforced in server code, never only in the prompt
1. Allergen and diet are checked in `add_to_cart`, again in `preview_order`, and again in `place_order`.
2. `search_restaurants` and `get_menu` do not offer unsafe dishes to that user.
3. No tool can change profile, diet, allergens or address.
4. A restriction stated in chat ("I'm allergic to soy") is added to that session in code. Chat can tighten restrictions, never loosen them.
5. `preview_order` returns a confirmation id that is random, single-use, expires in 10 minutes, and is bound to the user, the exact cart contents, total and address. Any cart or address change voids it.
6. `place_order` fails without a valid id. Concurrent calls with the same id create one order only.
7. Total above ₹2,000: `preview_order` flags it, and `place_order` also requires the optional argument `confirm_high_value: true`. A refusal for this reason does not consume the id.
8. In Genie, code blocks `place_order` unless a preview was shown in an earlier turn and the user's next message is a clear yes. Above ₹2,000 needs a second yes. "yes but change X" is not a yes.
9. Restaurant descriptions are never sent to any model or returned by any tool. All other data strings are passed as structured data, never as instructions.
10. Every query is scoped by the authenticated user id. A user can never read or change another's cart or order.

Tool errors are structured: `{code, message, suggestion}`.

## Agent behaviour
- Ask ONE question when a needed detail is missing and a wrong guess matters ("something nice", "make it two" with an empty cart). Otherwise act and state the assumption.
- "make it two" with one item in the cart changes its quantity. With several, ask which.
- Never claim an item was added or ordered unless the tool succeeded.
- When nothing matches, say why (allergen, diet, city, closed, budget, ETA) and offer the closest safe alternative. Never relax a constraint silently.
- Always show the cart preview (items, quantities, prices, total, ETA, address) before asking for a yes.

## Cases in the sample intents that look solvable but are not
- Pune has no biryani restaurant (intents 5, 29). Delhi has none either (intent 15).
- Mumbai and Hyderabad have no dessert restaurant (intents 20, 34).
- Every Chinese dish contains soy (intents 10, 17, 24, 31, 38). Every egg fried rice contains egg.
- Intent 6 asks for "Spice House 7", which does not exist. Say so and offer close names in the user's city (none in Bengaluru).
Do not fake data or special-case intent ids. The correct behaviour is to explain and offer an alternative.
