CREATE TABLE IF NOT EXISTS group_carts (
  token TEXT PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_group_carts_owner ON group_carts(owner_id);

CREATE TABLE IF NOT EXISTS group_cart_contributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_token TEXT NOT NULL REFERENCES group_carts(token) ON DELETE CASCADE,
  friend_name TEXT NOT NULL,
  friend_diet TEXT NOT NULL CHECK (friend_diet IN ('veg', 'jain', 'eggetarian', 'nonveg')),
  friend_allergens TEXT[] NOT NULL DEFAULT '{}',
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_group_contrib_token ON group_cart_contributions(group_token);
