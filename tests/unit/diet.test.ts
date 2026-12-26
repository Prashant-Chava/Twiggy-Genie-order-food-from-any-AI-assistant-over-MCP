import { describe, expect, it } from 'vitest';
import { isDietCompatible, isDishSafeForUser, tightenDiet, validateAllergens } from '../../src/domain/diet.js';

describe('diet & allergen rules', () => {
  it('enforces veg, jain, eggetarian, nonveg compatibility', () => {
    expect(isDietCompatible('veg', 'veg', false)).toBe(true);
    expect(isDietCompatible('veg', 'egg', true)).toBe(false);
    expect(isDietCompatible('jain', 'veg', true)).toBe(true);
    expect(isDietCompatible('jain', 'veg', false)).toBe(false);
    expect(isDietCompatible('eggetarian', 'egg', false)).toBe(true);
    expect(isDietCompatible('eggetarian', 'nonveg', false)).toBe(false);
    expect(isDietCompatible('nonveg', 'nonveg', false)).toBe(true);
  });

  it('blocks dishes containing user allergens', () => {
    expect(isDishSafeForUser('veg', ['peanut'], { veg_type: 'veg', jain_friendly: true, allergens: ['peanut'] })).toBe(false);
    expect(isDishSafeForUser('veg', ['peanut'], { veg_type: 'veg', jain_friendly: true, allergens: ['dairy'] })).toBe(true);
  });

  it('rejects unknown allergen values', () => {
    expect(() => validateAllergens(['peanut', 'sesame'])).toThrow(/Unknown allergen/);
  });

  it('tightens diet but never loosens it', () => {
    expect(tightenDiet('nonveg', 'veg')).toBe('veg');
    expect(tightenDiet('veg', 'jain')).toBe('jain');
    expect(tightenDiet('jain', 'nonveg')).toBe('jain');
  });
});
