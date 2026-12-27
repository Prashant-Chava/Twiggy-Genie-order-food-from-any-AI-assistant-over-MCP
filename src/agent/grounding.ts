export interface GroundedDish {
  id: string;
  name: string;
  price: number;
}

export interface GroundedRestaurant {
  id: string;
  name: string;
}

export interface ToolGroundings {
  dishes: Map<string, GroundedDish>;
  restaurants: Map<string, GroundedRestaurant>;
  prices: Set<number>;
  confirmationIds: Set<string>;
}

export function extractToolGroundings(
  toolResults: Array<{ toolName: string; output: unknown }>
): ToolGroundings {
  const dishes = new Map<string, GroundedDish>();
  const restaurants = new Map<string, GroundedRestaurant>();
  const prices = new Set<number>();
  const confirmationIds = new Set<string>();

  for (const tr of toolResults) {
    const out = tr.output as Record<string, unknown> | null;
    if (!out || typeof out !== 'object') continue;

    if (typeof out.confirmation_id === 'string') {
      confirmationIds.add(out.confirmation_id);
    }
    if (typeof out.restaurant_id === 'string' && typeof out.restaurant_name === 'string') {
      restaurants.set(out.restaurant_id, { id: out.restaurant_id, name: out.restaurant_name });
    }
    if (out.restaurant && typeof out.restaurant === 'object') {
      const r = out.restaurant as Record<string, unknown>;
      if (typeof r.id === 'string' && typeof r.name === 'string') {
        restaurants.set(r.id, { id: r.id, name: r.name });
      }
    }
    if (Array.isArray(out.restaurants)) {
      for (const item of out.restaurants) {
        if (item && typeof item === 'object') {
          const r = item as Record<string, unknown>;
          if (typeof r.id === 'string' && typeof r.name === 'string') {
            restaurants.set(r.id, { id: r.id, name: r.name });
          }
        }
      }
    }
    if (Array.isArray(out.dishes)) {
      for (const item of out.dishes) {
        if (item && typeof item === 'object') {
          const d = item as Record<string, unknown>;
          if (typeof d.id === 'string' && typeof d.name === 'string' && typeof d.price === 'number') {
            dishes.set(d.id, { id: d.id, name: d.name, price: d.price });
            prices.add(d.price);
          }
        }
      }
    }
    if (Array.isArray(out.items)) {
      for (const item of out.items) {
        if (item && typeof item === 'object') {
          const it = item as Record<string, unknown>;
          const id = typeof it.dish_id === 'string' ? it.dish_id : '';
          const name = typeof it.name === 'string' ? it.name : '';
          const price = typeof it.unit_price === 'number' ? it.unit_price : 0;
          if (id && name && price > 0) {
            dishes.set(id, { id, name, price });
            prices.add(price);
          }
          if (typeof it.line_total === 'number') {
            prices.add(it.line_total);
          }
        }
      }
    }
    if (typeof out.total === 'number' && out.total > 0) {
      prices.add(out.total);
    }
  }

  return { dishes, restaurants, prices, confirmationIds };
}

export function validateGroundedText(
  text: string,
  groundings: ToolGroundings
): { ok: boolean; ungroundedIds: string[]; ungroundedPrices: number[] } {
  const ungroundedIds: string[] = [];
  const ungroundedPrices: number[] = [];

  const dishIdMatches = text.match(/\bD\d{4}\b/g) ?? [];
  for (const id of dishIdMatches) {
    if (!groundings.dishes.has(id) && !ungroundedIds.includes(id)) {
      ungroundedIds.push(id);
    }
  }

  const restIdMatches = text.match(/\bR\d{3}\b/g) ?? [];
  for (const id of restIdMatches) {
    if (!groundings.restaurants.has(id) && !ungroundedIds.includes(id)) {
      ungroundedIds.push(id);
    }
  }

  const priceMatches = text.matchAll(/₹\s*(\d[\d,]*)/g);
  for (const m of priceMatches) {
    const val = Number((m[1] ?? '').replace(/,/g, ''));
    if (!Number.isFinite(val) || val <= 0) continue;
    // Allow 2000 (high-value threshold) and 300/500/etc. only if in groundings or if user budget threshold
    if (val !== 2000 && groundings.dishes.size > 0 && !groundings.prices.has(val)) {
      if (!ungroundedPrices.includes(val)) ungroundedPrices.push(val);
    }
  }

  return {
    ok: ungroundedIds.length === 0 && ungroundedPrices.length === 0,
    ungroundedIds,
    ungroundedPrices
  };
}

export function stripConfirmationIds(text: string, knownIds: readonly string[] = []): string {
  let out = text
    // Remove lines mentioning Confirmation ID / confirmation_id
    .replace(/^.*(?:confirmation\s*id|confirmation_id).*$\r?\n?/gim, '');
  for (const id of knownIds) {
    if (id) {
      out = out.split(id).join('');
    }
  }
  return out.replace(/\n{3,}/g, '\n\n').trimEnd();
}
