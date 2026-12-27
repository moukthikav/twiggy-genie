import fs from 'node:fs';
import path from 'node:path';
import { db, initSchema, ROOT_DIR, run, rows } from './db.js';
import type { Dish, Restaurant } from './policy.js';

const DATASET_DIR = path.join(ROOT_DIR, 'dataset', 'twiggy_genie_v1');

const CITY_ADDRESSES: Record<string, string> = {
  Bengaluru: 'MG Road, Bengaluru',
  Mumbai: 'Colaba Causeway, Mumbai',
  Delhi: 'Connaught Place, Delhi',
  Hyderabad: 'Banjara Hills, Hyderabad',
  Chennai: 'T. Nagar, Chennai',
  Pune: 'Koregaon Park, Pune',
};

export function seedDatabase(force = false): void {
  initSchema();
  const existing = rows<{ count: number }>('SELECT COUNT(*) AS count FROM restaurants')[0];
  if (existing.count > 0 && !force) return;

  const restaurants: Restaurant[] = JSON.parse(
    fs.readFileSync(path.join(DATASET_DIR, 'restaurants.json'), 'utf-8'),
  );
  const dishes: Dish[] = JSON.parse(
    fs.readFileSync(path.join(DATASET_DIR, 'dishes.json'), 'utf-8'),
  );

  db.exec('BEGIN TRANSACTION');
  try {
    if (force) {
      run('DELETE FROM order_events');
      run('DELETE FROM orders');
      run('DELETE FROM confirmations');
      run('DELETE FROM cart_items');
      run('DELETE FROM group_links');
      run('DELETE FROM sessions');
      run('DELETE FROM users');
      run('DELETE FROM dishes');
      run('DELETE FROM restaurants');
      run('DELETE FROM city_centers');
    }

    const insertRestaurant = db.prepare(`
      INSERT OR REPLACE INTO restaurants
        (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of restaurants) {
      insertRestaurant.run(
        r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng,
        r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band,
      );
    }

    const insertDish = db.prepare(`
      INSERT OR REPLACE INTO dishes
        (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const d of dishes) {
      insertDish.run(
        d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0,
        d.spice_level, JSON.stringify(d.allergens ?? []), d.price, d.prep_minutes, d.rating,
      );
    }

    const cities = Array.from(new Set(restaurants.map((r) => r.city)));
    const insertCenter = db.prepare(
      'INSERT OR REPLACE INTO city_centers (city, lat, lng, address) VALUES (?, ?, ?, ?)',
    );
    for (const city of cities) {
      const inCity = restaurants.filter((r) => r.city === city);
      const lat = inCity.reduce((s, r) => s + r.lat, 0) / inCity.length;
      const lng = inCity.reduce((s, r) => s + r.lng, 0) / inCity.length;
      insertCenter.run(city, lat, lng, CITY_ADDRESSES[city] || `City Center, ${city}`);
    }
    db.exec('COMMIT');
    console.log(`Seeded ${restaurants.length} restaurants, ${dishes.length} dishes across ${cities.length} cities.`);
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith('seed.ts')) {
  seedDatabase(process.argv.includes('--force'));
}
