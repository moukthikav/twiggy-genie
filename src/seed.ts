import path from 'node:path';
import { batch, initSchema, rows, type DbStatement } from './db.js';
import type { Dish, Restaurant } from './policy.js';
// Bundled as a TS module so Vercel's Function tracer includes the full catalogue.
import { DISHES, RESTAURANTS } from './data/catalogue.js';

const CITY_ADDRESSES: Record<string, string> = {
  Bengaluru: 'MG Road, Bengaluru',
  Mumbai: 'Colaba Causeway, Mumbai',
  Delhi: 'Connaught Place, Delhi',
  Hyderabad: 'Banjara Hills, Hyderabad',
  Chennai: 'T. Nagar, Chennai',
  Pune: 'Koregaon Park, Pune',
};

const DISH_CHUNK = 500;

export async function seedDatabase(force = false): Promise<void> {
  await initSchema();

  const restaurants: Restaurant[] = RESTAURANTS;
  const dishes: Dish[] = DISHES;

  // Idempotent check: only skip when the full catalogue is already present.
  const existing = (await rows<{ r: number; d: number }>(
    'SELECT (SELECT COUNT(*) FROM restaurants) AS r, (SELECT COUNT(*) FROM dishes) AS d',
  ))[0];
  if (!force && existing && Number(existing.r) >= restaurants.length && Number(existing.d) >= dishes.length) {
    return;
  }

  if (force) {
    const deletes = [
      'DELETE FROM order_events', 'DELETE FROM orders', 'DELETE FROM confirmations',
      'DELETE FROM cart_items', 'DELETE FROM group_links', 'DELETE FROM sessions',
      'DELETE FROM users', 'DELETE FROM dishes', 'DELETE FROM restaurants', 'DELETE FROM city_centers',
    ];
    await batch(deletes.map((sql) => ({ sql })), 'write');
  }

  // Restaurants first (dishes reference them), then dishes in chunks, then city centres.
  const restaurantStatements: DbStatement[] = restaurants.map((r) => ({
    sql: `INSERT OR REPLACE INTO restaurants
          (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng,
      r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band],
  }));
  await batch(restaurantStatements, 'write');

  const dishStatements: DbStatement[] = dishes.map((d) => ({
    sql: `INSERT OR REPLACE INTO dishes
          (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0,
      d.spice_level, JSON.stringify(d.allergens ?? []), d.price, d.prep_minutes, d.rating],
  }));
  for (let i = 0; i < dishStatements.length; i += DISH_CHUNK) {
    await batch(dishStatements.slice(i, i + DISH_CHUNK), 'write');
  }

  const cities = Array.from(new Set(restaurants.map((r) => r.city)));
  const centerStatements: DbStatement[] = cities.map((city) => {
    const inCity = restaurants.filter((r) => r.city === city);
    const lat = inCity.reduce((s, r) => s + r.lat, 0) / inCity.length;
    const lng = inCity.reduce((s, r) => s + r.lng, 0) / inCity.length;
    return {
      sql: 'INSERT OR REPLACE INTO city_centers (city, lat, lng, address) VALUES (?, ?, ?, ?)',
      args: [city, lat, lng, CITY_ADDRESSES[city] || `City Center, ${city}`],
    };
  });
  await batch(centerStatements, 'write');

  console.log(`Seeded ${restaurants.length} restaurants, ${dishes.length} dishes across ${cities.length} cities.`);
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith('seed.ts')) {
  await seedDatabase(process.argv.includes('--force'));
}
