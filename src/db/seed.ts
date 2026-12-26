import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool.js';

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

export async function seedDatabase(): Promise<{ restaurants: number; dishes: number }> {
  const restaurantsRaw = JSON.parse(
    await fs.readFile(path.join(rootDir, 'data', 'restaurants.json'), 'utf8')
  ) as RawRestaurant[];
  const dishesRaw = JSON.parse(
    await fs.readFile(path.join(rootDir, 'data', 'dishes.json'), 'utf8')
  ) as RawDish[];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
       SELECT * FROM UNNEST(
         $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
         $6::float8[], $7::float8[], $8::numeric[], $9::text[], $10::boolean[], $11::int[]
       )
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         city = EXCLUDED.city,
         cuisine = EXCLUDED.cuisine,
         description = EXCLUDED.description,
         lat = EXCLUDED.lat,
         lng = EXCLUDED.lng,
         rating = EXCLUDED.rating,
         open_hours = EXCLUDED.open_hours,
         is_open = EXCLUDED.is_open,
         price_band = EXCLUDED.price_band`,
      [
        restaurantsRaw.map((r) => r.id),
        restaurantsRaw.map((r) => r.name),
        restaurantsRaw.map((r) => r.city),
        restaurantsRaw.map((r) => r.cuisine),
        restaurantsRaw.map((r) => r.description),
        restaurantsRaw.map((r) => r.lat),
        restaurantsRaw.map((r) => r.lng),
        restaurantsRaw.map((r) => r.rating),
        restaurantsRaw.map((r) => r.open_hours),
        restaurantsRaw.map((r) => r.is_open),
        restaurantsRaw.map((r) => r.price_band)
      ]
    );

    const chunkSize = 500;
    for (let i = 0; i < dishesRaw.length; i += chunkSize) {
      const chunk = dishesRaw.slice(i, i + chunkSize);
      await client.query(
        `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
         SELECT t.id, t.restaurant_id, t.name, t.veg_type, t.jain_friendly, t.spice_level, a.allergens, t.price, t.prep_minutes, t.rating
         FROM UNNEST(
           $1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[],
           $6::int[], $7::text[], $8::int[], $9::int[], $10::numeric[]
         ) AS t(id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens_csv, price, prep_minutes, rating)
         CROSS JOIN LATERAL (
           SELECT CASE WHEN t.allergens_csv = '' THEN '{}'::text[] ELSE string_to_array(t.allergens_csv, ',') END AS allergens
         ) a
         ON CONFLICT (id) DO UPDATE SET
           restaurant_id = EXCLUDED.restaurant_id,
           name = EXCLUDED.name,
           veg_type = EXCLUDED.veg_type,
           jain_friendly = EXCLUDED.jain_friendly,
           spice_level = EXCLUDED.spice_level,
           allergens = EXCLUDED.allergens,
           price = EXCLUDED.price,
           prep_minutes = EXCLUDED.prep_minutes,
           rating = EXCLUDED.rating`,
        [
          chunk.map((d) => d.id),
          chunk.map((d) => d.restaurant_id),
          chunk.map((d) => d.name),
          chunk.map((d) => d.veg_type),
          chunk.map((d) => d.jain_friendly),
          chunk.map((d) => d.spice_level),
          chunk.map((d) => d.allergens.join(',')),
          chunk.map((d) => d.price),
          chunk.map((d) => d.prep_minutes),
          chunk.map((d) => d.rating)
        ]
      );
    }

    await client.query('COMMIT');
    return { restaurants: restaurantsRaw.length, dishes: dishesRaw.length };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seedDatabase()
    .then((counts) => {
      console.log(`Seeded ${counts.restaurants} restaurants and ${counts.dishes} dishes.`);
      return pool.end();
    })
    .catch((err) => {
      console.error('Seed failed:', err);
      process.exit(1);
    });
}
