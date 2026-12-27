import { describe, expect, it } from 'vitest';
import {
  extractAllergensFromText,
  extractBudgetFromText,
  extractDietFromText,
  isClearYes
} from '../../src/agent/session.js';

describe('Genie Guardrails 4 & 8 helpers', () => {
  it('extracts allergens and diets from chat text', () => {
    expect(extractAllergensFromText("I'm allergic to soy and no peanuts")).toEqual(['peanut', 'soy']);
    expect(extractAllergensFromText('without dairy, eggless')).toEqual(['dairy', 'egg']);
    expect(extractDietFromText('I am vegetarian')).toBe('veg');
    expect(extractDietFromText('jain food please')).toBe('jain');
    expect(extractBudgetFromText('something spicy under 300')).toBe(300);
    expect(extractBudgetFromText('order the best biryani under the 500')).toBe(500);
  });

  it('accepts unambiguous yes and rejects qualified yes', () => {
    expect(isClearYes('yes')).toBe(true);
    expect(isClearYes('Yes, please!')).toBe(true);
    expect(isClearYes('go ahead')).toBe(true);
    expect(isClearYes('confirm')).toBe(true);

    expect(isClearYes('yes but remove one')).toBe(false);
    expect(isClearYes('yes, change it to 2')).toBe(false);
    expect(isClearYes('no')).toBe(false);
    expect(isClearYes('wait')).toBe(false);
  });
});
