import { describe, expect, it } from 'vitest';
import {
  extractToolGroundings,
  stripConfirmationIds,
  validateGroundedText
} from '../../src/agent/grounding.js';
import { isClearYes } from '../../src/agent/session.js';
import { authenticateBearerToken, createEvalToken } from '../../src/services/auth.service.js';
import { searchRestaurants } from '../../src/services/catalog.service.js';

const NOON_IST = () => new Date('2026-12-26T12:00:00+05:30');

describe('Grounding, confirmation stripping, and dish search', () => {
  it('flags dish IDs and prices not returned by tools in the conversation', () => {
    const groundings = extractToolGroundings([
      {
        toolName: 'get_menu',
        output: {
          restaurant: { id: 'R019', name: 'Royal Co 19' },
          dishes: [{ id: 'D0472', name: 'Veg Hakka Noodles (Regular)', price: 286 }]
        }
      }
    ]);
    const bad = validateGroundedText('I recommend **Chicken 65** (D9999) for ₹199.', groundings);
    expect(bad.ok).toBe(false);
    expect(bad.ungroundedIds).toContain('D9999');

    const good = validateGroundedText(
      'I recommend **Veg Hakka Noodles (Regular)** (D0472) for ₹286 from Royal Co 19.',
      groundings
    );
    expect(good.ok).toBe(true);
  });

  it('searches "biryani" across dish names in the user city', async () => {
    const search = async (city: string) => {
      const { token } = await createEvalToken({ diet: 'nonveg', allergens: [], city });
      const user = await authenticateBearerToken(token);
      return searchRestaurants(user, { query: 'biryani', veg: 'nonveg', limit: 50 }, { clock: NOON_IST });
    };
    const blr = await search('Bengaluru');
    expect(blr.restaurants).toEqual([]);
    expect(blr.no_match?.code).toBe('NOT_SERVED_IN_CITY');
    expect(blr.no_match?.available_in_cities).toEqual(['Chennai', 'Hyderabad', 'Mumbai']);

    const hyd = await search('Hyderabad');
    expect(hyd.restaurants.length).toBeGreaterThan(0);
    for (const d of hyd.restaurants.flatMap((r) => r.matched_dishes)) {
      expect(d.name).toMatch(/biryani/i);
      expect(d.veg_type).toBe('nonveg');
    }
  });

  it('treats "place order" as a clear yes and rejects "ok order"', () => {
    expect(isClearYes('place order')).toBe(true);
    expect(isClearYes('place the order')).toBe(true);
    expect(isClearYes('ok order')).toBe(false);
  });

  it('strips confirmation IDs and UUIDs from user-facing text', () => {
    const cid = 'bf7a4b58-c9de-4119-aa02-d66fced57379';
    const raw = `Here is your preview:\n**Confirmation ID:** ${cid}\nTotal: ₹286\nReply yes to confirm.`;
    const cleaned = stripConfirmationIds(raw, [cid]);
    expect(cleaned).not.toContain(cid);
    expect(cleaned).not.toMatch(/Confirmation ID/i);
    expect(cleaned).toContain('Total: ₹286');
  });
});
