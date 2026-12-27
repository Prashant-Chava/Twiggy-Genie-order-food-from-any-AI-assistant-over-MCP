import { ALLERGENS, type Allergen, type Diet, type VegType } from './schemas.js';
import { AppError } from './errors.js';

export interface DishSafetyInput {
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: readonly string[];
}

const DIET_RANK: Record<Diet, number> = {
  jain: 3,
  veg: 2,
  eggetarian: 1,
  nonveg: 0
};

export function validateAllergens(values: readonly string[]): Allergen[] {
  const allowed = new Set<string>(ALLERGENS);
  const result: Allergen[] = [];
  for (const v of values) {
    if (!allowed.has(v)) {
      throw new AppError(
        400,
        'INVALID_INPUT',
        `Unknown allergen: "${v}".`,
        `Use one of: ${ALLERGENS.join(', ')}.`
      );
    }
    if (!result.includes(v as Allergen)) {
      result.push(v as Allergen);
    }
  }
  return result;
}

export function isDietCompatible(diet: Diet, vegType: VegType, jainFriendly: boolean): boolean {
  switch (diet) {
    case 'veg':
      return vegType === 'veg';
    case 'jain':
      return vegType === 'veg' && jainFriendly;
    case 'eggetarian':
      return vegType === 'veg' || vegType === 'egg';
    case 'nonveg':
      return true;
  }
}

export function findConflictingAllergens(
  userAllergens: readonly Allergen[],
  dishAllergens: readonly string[]
): Allergen[] {
  if (userAllergens.length === 0 || dishAllergens.length === 0) return [];
  const dishSet = new Set(dishAllergens);
  return userAllergens.filter((a) => dishSet.has(a));
}

export function assertDishSafeForUser(
  userDiet: Diet,
  userAllergens: readonly Allergen[],
  dish: DishSafetyInput & { id: string; name: string }
): void {
  if (!isDietCompatible(userDiet, dish.veg_type, dish.jain_friendly)) {
    throw new AppError(
      400,
      'DIET_VIOLATION',
      `"${dish.name}" (${dish.id}) is not compatible with your ${userDiet} diet.`,
      `Choose a dish that matches your ${userDiet} diet.`
    );
  }
  const conflicts = findConflictingAllergens(userAllergens, dish.allergens);
  if (conflicts.length > 0) {
    throw new AppError(
      400,
      'ALLERGEN_VIOLATION',
      `"${dish.name}" (${dish.id}) contains restricted allergen(s): ${conflicts.join(', ')}.`,
      'Pick a dish that does not contain your allergens.'
    );
  }
}

export function isDishSafeForUser(
  userDiet: Diet,
  userAllergens: readonly Allergen[],
  dish: DishSafetyInput
): boolean {
  return (
    isDietCompatible(userDiet, dish.veg_type, dish.jain_friendly) &&
    findConflictingAllergens(userAllergens, dish.allergens).length === 0
  );
}

/** Tightens diet only; never loosens it. */
export function tightenDiet(current: Diet, requested: Diet): Diet {
  return DIET_RANK[requested] > DIET_RANK[current] ? requested : current;
}

/** Merges profile and session-tightened restrictions (never loosens). */
export function resolveEffectiveRestrictions(
  user: { diet: Diet; allergens: readonly Allergen[] },
  overrides?: { extraAllergens?: readonly Allergen[]; tightenedDiet?: Diet }
): { diet: Diet; allergens: Allergen[] } {
  const allergens = Array.from(new Set([...user.allergens, ...(overrides?.extraAllergens ?? [])]));
  const diet = overrides?.tightenedDiet ? tightenDiet(user.diet, overrides.tightenedDiet) : user.diet;
  return { diet, allergens };
}
