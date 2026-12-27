import { z } from 'zod';

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];
export const DietSchema = z.enum(DIETS);

export const ALLERGENS = [
  'peanut',
  'tree_nut',
  'dairy',
  'gluten',
  'soy',
  'egg',
  'shellfish'
] as const;
export type Allergen = (typeof ALLERGENS)[number];
export const AllergenSchema = z.enum(ALLERGENS);

export const VEG_TYPES = ['veg', 'egg', 'nonveg'] as const;
export type VegType = (typeof VEG_TYPES)[number];

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED'
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CANCELLABLE_STATUSES: ReadonlySet<OrderStatus> = new Set(['PLACED', 'ACCEPTED']);

export const EvalTokenInputSchema = z.object({
  diet: DietSchema,
  allergens: z.array(AllergenSchema).default([]),
  city: z.string().trim().min(1),
  budget: z.number().int().positive().optional()
});
export type EvalTokenInput = z.infer<typeof EvalTokenInputSchema>;

export const SignupInputSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(6),
  name: z.string().trim().min(1).default('Guest'),
  diet: DietSchema,
  allergens: z.array(AllergenSchema).default([]),
  city: z.string().trim().min(1),
  address_label: z.string().trim().min(1),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  default_budget: z.number().int().positive().nullable().optional()
});

export const LoginInputSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1)
});

export const UpdateProfileInputSchema = z.object({
  name: z.string().trim().min(1).optional(),
  diet: DietSchema.optional(),
  allergens: z.array(AllergenSchema).optional(),
  city: z.string().trim().min(1).optional(),
  address_label: z.string().trim().min(1).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  default_budget: z.number().int().positive().nullable().optional()
});

export const SearchRestaurantsInputSchema = z.object({
  query: z.string().trim().optional(),
  cuisine: z.string().trim().optional(),
  veg: z.enum(['veg', 'jain', 'egg', 'nonveg']).optional(),
  max_eta_minutes: z.number().int().positive().optional(),
  min_rating: z.number().min(0).max(5).optional(),
  max_price_band: z.number().int().min(1).max(4).optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  max_price: z.number().int().positive().optional(),
  exclude_allergens: z.array(z.string()).optional(),
  open_only: z.boolean().default(true),
  limit: z.number().int().min(1).max(50).default(10)
});
export type SearchRestaurantsInput = z.infer<typeof SearchRestaurantsInputSchema>;

export const GetMenuInputSchema = z.object({
  restaurant_id: z.string().trim().min(1),
  query: z.string().trim().optional(),
  max_price: z.number().int().positive().optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  max_spice: z.number().int().min(0).max(5).optional(),
  veg: z.enum(['veg', 'jain', 'egg', 'nonveg']).optional(),
  jain_only: z.boolean().optional()
});
export type GetMenuInput = z.infer<typeof GetMenuInputSchema>;

export const AddToCartInputSchema = z.object({
  dish_id: z.string().trim().min(1),
  quantity: z.number().int().min(0),
  replace_cart: z.boolean().default(false)
});
export type AddToCartInput = z.infer<typeof AddToCartInputSchema>;

export const PlaceOrderInputSchema = z.object({
  confirmation_id: z.string().uuid(),
  confirm_high_value: z.boolean().optional()
});
export type PlaceOrderInput = z.infer<typeof PlaceOrderInputSchema>;

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  diet: Diet;
  allergens: Allergen[];
  city: string;
  address_label: string;
  lat: number;
  lng: number;
  default_budget: number | null;
  is_eval: boolean;
}
