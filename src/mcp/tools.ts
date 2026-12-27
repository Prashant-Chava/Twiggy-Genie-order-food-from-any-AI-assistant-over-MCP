import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { AppError } from '../domain/errors.js';
import type { Clock } from '../domain/hours.js';
import type { Allergen, Diet, UserProfile } from '../domain/schemas.js';
import { addToCart, viewCart } from '../services/cart.service.js';
import { getMenu, searchRestaurants } from '../services/catalog.service.js';
import { cancelOrder, placeOrder, previewOrder, trackOrder } from '../services/order.service.js';

function okResult<T extends Record<string, unknown>>(data: T): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data
  };
}

function errorResult(err: unknown): CallToolResult {
  if (err instanceof AppError) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(err.toJSON()) }]
    };
  }
  const message = err instanceof Error ? err.message : 'Unexpected tool error.';
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          code: 'INTERNAL_ERROR',
          message,
          suggestion: 'Retry or check tool arguments.'
        })
      }
    ]
  };
}

const SearchRestaurantsOutputSchema = z.object({
  city: z.string(),
  restaurants: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      cuisine: z.string(),
      rating: z.number(),
      price_band: z.number(),
      open_hours: z.string(),
      is_open_now: z.boolean(),
      distance_km: z.number(),
      estimated_eta_minutes: z.number(),
      matching_safe_dish_count: z.number(),
      matched_dishes: z.array(
        z.object({ id: z.string(), name: z.string(), veg_type: z.enum(['veg', 'egg', 'nonveg']), price: z.number() })
      )
    })
  ),
  no_match: z
    .object({
      code: z.enum(['NOT_SERVED_IN_CITY', 'DIET_OR_ALLERGEN', 'CLOSED_NOW', 'OVER_BUDGET', 'OTHER_FILTERS']),
      message: z.string(),
      cheapest_price: z.number().optional(),
      available_in_cities: z.array(z.string()).optional()
    })
    .optional()
});

const GetMenuOutputSchema = z.object({
  restaurant: z.object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    cuisine: z.string(),
    rating: z.number(),
    open_hours: z.string(),
    is_open_now: z.boolean(),
    distance_km: z.number()
  }),
  dishes: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      veg_type: z.enum(['veg', 'egg', 'nonveg']),
      jain_friendly: z.boolean(),
      spice_level: z.number(),
      allergens: z.array(z.string()),
      price: z.number(),
      prep_minutes: z.number(),
      rating: z.number()
    })
  )
});

const CartItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  unit_price: z.number(),
  quantity: z.number(),
  line_total: z.number(),
  prep_minutes: z.number()
});

const ViewCartOutputSchema = z.object({
  restaurant_id: z.string().nullable(),
  restaurant_name: z.string().nullable(),
  items: z.array(CartItemSchema),
  total: z.number(),
  estimated_eta_minutes: z.number().nullable(),
  budget_warning: z.string().nullable()
});

const PreviewOrderOutputSchema = z.object({
  confirmation_id: z.string(),
  expires_at: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  items: z.array(
    z.object({
      dish_id: z.string(),
      name: z.string(),
      unit_price: z.number(),
      quantity: z.number(),
      line_total: z.number()
    })
  ),
  total: z.number(),
  estimated_eta_minutes: z.number(),
  delivery_address: z.string(),
  high_value: z.boolean(),
  budget_warning: z.string().nullable()
});

const PlaceOrderOutputSchema = z.object({
  order_id: z.string(),
  status: z.literal('PLACED'),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  items: z.array(
    z.object({
      dish_id: z.string(),
      name: z.string(),
      unit_price: z.number(),
      quantity: z.number(),
      line_total: z.number()
    })
  ),
  total: z.number(),
  eta_minutes: z.number(),
  delivery_address: z.string(),
  placed_at: z.string()
});

const TrackOrderOutputSchema = z.object({
  order_id: z.string(),
  status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  total: z.number(),
  eta_minutes: z.number(),
  placed_at: z.string(),
  updated_at: z.string(),
  items: z.array(
    z.object({
      dish_id: z.string(),
      name: z.string(),
      unit_price: z.number(),
      quantity: z.number()
    })
  )
});

const CancelOrderOutputSchema = z.object({
  order_id: z.string(),
  status: z.literal('CANCELLED'),
  cancelled_at: z.string()
});

export interface McpSessionRestrictions {
  extraAllergens?: readonly Allergen[];
  tightenedDiet?: Diet;
  budgetLimit?: number;
}

export function registerMcpTools(
  server: McpServer,
  user: UserProfile,
  clock?: Clock,
  sessionRestrictions?: McpSessionRestrictions
): void {
  const ctx = {
    ...(clock ? { clock } : {}),
    ...(sessionRestrictions?.extraAllergens ? { extraAllergens: sessionRestrictions.extraAllergens } : {}),
    ...(sessionRestrictions?.tightenedDiet ? { tightenedDiet: sessionRestrictions.tightenedDiet } : {}),
    ...(sessionRestrictions?.budgetLimit ? { budgetLimit: sessionRestrictions.budgetLimit } : {})
  };

  server.registerTool(
    'search_restaurants',
    {
      description: 'Search open restaurants in the user city with safe dishes matching diet, allergens, cuisine, price, rating, and ETA. veg=nonveg returns only non-veg. Each result lists top matched_dishes; empty results include no_match with the real reason.',
      inputSchema: {
        query: z.string().optional(),
        cuisine: z.string().optional(),
        veg: z.enum(['veg', 'jain', 'egg', 'nonveg']).optional(),
        max_eta_minutes: z.number().int().positive().optional(),
        min_rating: z.number().min(0).max(5).optional(),
        max_price_band: z.number().int().min(1).max(4).optional(),
        min_spice: z.number().int().min(0).max(5).optional(),
        max_price: z.number().int().positive().optional(),
        exclude_allergens: z.array(z.string()).optional(),
        open_only: z.boolean().optional(),
        limit: z.number().int().min(1).max(50).optional()
      },
      outputSchema: SearchRestaurantsOutputSchema
    },
    async (args) => {
      try {
        return okResult(await searchRestaurants(user, args, ctx));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'get_menu',
    {
      description: 'Get safe dishes on a restaurant menu filtered by the user diet and allergens.',
      inputSchema: {
        restaurant_id: z.string().min(1),
        query: z.string().optional(),
        max_price: z.number().int().positive().optional(),
        min_spice: z.number().int().min(0).max(5).optional(),
        max_spice: z.number().int().min(0).max(5).optional(),
        veg: z.enum(['veg', 'jain', 'egg', 'nonveg']).optional(),
        jain_only: z.boolean().optional()
      },
      outputSchema: GetMenuOutputSchema
    },
    async (args) => {
      try {
        return okResult(await getMenu(user, args, ctx));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'add_to_cart',
    {
      description: 'Add or update a dish in the cart (quantity=0 removes it). Enforces diet, allergens, city, open status, and single-restaurant cart.',
      inputSchema: {
        dish_id: z.string().min(1),
        quantity: z.number().int().min(0),
        replace_cart: z.boolean().optional()
      },
      outputSchema: ViewCartOutputSchema
    },
    async (args) => {
      try {
        return okResult(await addToCart(user, args, ctx));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'view_cart',
    {
      description: 'View the current cart items, total, estimated ETA, and any budget warning.',
      inputSchema: {},
      outputSchema: ViewCartOutputSchema
    },
    async () => {
      try {
        return okResult(await viewCart(user, ctx));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'preview_order',
    {
      description: 'Validate cart and generate a single-use, 10-minute confirmation_id bound to user, cart, total, and address.',
      inputSchema: {},
      outputSchema: PreviewOrderOutputSchema
    },
    async () => {
      try {
        return okResult(await previewOrder(user, ctx));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'place_order',
    {
      description: 'Place an order using a valid confirmation_id from preview_order. Orders above ₹2000 require confirm_high_value: true.',
      inputSchema: {
        confirmation_id: z.string().optional(),
        confirm_high_value: z.boolean().optional()
      },
      outputSchema: PlaceOrderOutputSchema
    },
    async (args) => {
      try {
        return okResult(await placeOrder(user, args, ctx));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'track_order',
    {
      description: 'Track an order status and details for the authenticated user.',
      inputSchema: {
        order_id: z.string().min(1)
      },
      outputSchema: TrackOrderOutputSchema
    },
    async (args) => {
      try {
        return okResult(await trackOrder(user, args.order_id));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'cancel_order',
    {
      description: 'Cancel an order if its status is PLACED or ACCEPTED.',
      inputSchema: {
        order_id: z.string().min(1)
      },
      outputSchema: CancelOrderOutputSchema
    },
    async (args) => {
      try {
        return okResult(await cancelOrder(user, args.order_id, clock));
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
