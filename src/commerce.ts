import crypto from 'node:crypto';
import { db, row, rows, run } from './db.js';
import type { User } from './auth.js';
import {
  CANCELLABLE_STATUSES,
  CONFIRMATION_TTL_MS,
  HARD_ORDER_LIMIT,
  ORDER_STATUSES,
  ORDER_STEP_MS,
  checkDishAllowed,
  dishEtaMinutes,
  haversineKm,
  normalizeAllergens,
  orderEtaMinutes,
  sanitizeDescription,
  statusFromElapsed,
  travelMinutes,
  type Dish,
  type OrderStatus,
  type Restaurant,
} from './policy.js';

export class CommerceError extends Error {
  constructor(
    public code: string,
    message: string,
    public details: Record<string, unknown> = {},
    public httpStatus = 400,
  ) {
    super(message);
    this.name = 'CommerceError';
  }
}

export interface RestaurantRow extends Omit<Restaurant, 'is_open'> {
  is_open: number;
}

export interface DishRow extends Omit<Dish, 'jain_friendly' | 'allergens'> {
  jain_friendly: number;
  allergens: string;
}

export interface CartItem {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  quantity: number;
  line_total: number;
  prep_minutes: number;
  eta_minutes: number;
  is_open: boolean;
}

export interface Cart {
  items: CartItem[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  taxes: number;
  total: number;
  eta_minutes: number;
  restaurant_ids: string[];
  constraints: {
    diet: string;
    allergens: string[];
    budget: number;
    hard_limit: number;
  };
  warnings: string[];
  above_hard_limit: boolean;
}

export interface OrderRecord {
  id: string;
  user_id: string;
  status: OrderStatus;
  items: CartItem[];
  subtotal: number;
  total: number;
  address: string;
  city: string;
  eta_minutes: number;
  confirmation_id: string;
  placed_at: number;
  cancelled_at: number | null;
  cancel_reason: string | null;
  timeline: Array<{ status: string; at: number }>;
  eta_remaining_minutes: number;
}

let statusChangeListener: ((order: OrderRecord) => void) | null = null;
export function onOrderStatusChange(listener: (order: OrderRecord) => void): void {
  statusChangeListener = listener;
}

function toRestaurant(r: RestaurantRow) {
  return {
    ...r,
    description: sanitizeDescription(r.description),
    is_open: Boolean(r.is_open),
  };
}

function toDish(d: DishRow): Dish {
  return {
    ...d,
    jain_friendly: Boolean(d.jain_friendly),
    allergens: JSON.parse(d.allergens || '[]'),
  };
}

function getRestaurantById(id: string): RestaurantRow {
  const r = row<RestaurantRow>('SELECT * FROM restaurants WHERE id = ?', id);
  if (!r) throw new CommerceError('RESTAURANT_NOT_FOUND', `Restaurant ${id} not found.`, {}, 404);
  return r;
}

function getDishById(id: string): { dish: Dish; restaurant: RestaurantRow } {
  const d = row<DishRow>('SELECT * FROM dishes WHERE id = ?', id);
  if (!d) throw new CommerceError('DISH_NOT_FOUND', `Dish ${id} not found.`, {}, 404);
  return { dish: toDish(d), restaurant: getRestaurantById(d.restaurant_id) };
}

export interface RestaurantFilters {
  query?: string;
  cuisine?: string;
  city?: string;
  veg?: boolean;
  jain?: boolean;
  min_rating?: number;
  max_price?: number;
  max_eta?: number;
  open_only?: boolean;
  limit?: number;
}

export function searchRestaurants(user: User, filters: RestaurantFilters = {}) {
  const city = filters.city || user.city;
  const where: string[] = [];
  const params: unknown[] = [];
  if (city) { where.push('city = ?'); params.push(city); }
  if (filters.cuisine) { where.push('LOWER(cuisine) = LOWER(?)'); params.push(filters.cuisine); }
  if (filters.query) {
    where.push('(LOWER(name) LIKE ? OR LOWER(cuisine) LIKE ?)');
    const q = `%${filters.query.toLowerCase()}%`;
    params.push(q, q);
  }
  if (filters.min_rating != null) { where.push('rating >= ?'); params.push(filters.min_rating); }
  if (filters.open_only !== false) { where.push('is_open = 1'); }
  const sql = `SELECT * FROM restaurants ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY rating DESC, id ASC`;
  let restaurants = rows<RestaurantRow>(sql, ...params).map((r) => {
    const dishRows = rows<DishRow>('SELECT * FROM dishes WHERE restaurant_id = ?', r.id).map(toDish);
    const travel = travelMinutes(haversineKm(r.lat, r.lng, user.lat, user.lng));
    const etas = dishRows.map((d) => dishEtaMinutes(d, r, user));
    const prices = dishRows.map((d) => d.price);
    const allowed = dishRows.filter((d) => checkDishAllowed(d, user).allowed);
    return {
      ...toRestaurant(r),
      distance_km: Number(haversineKm(r.lat, r.lng, user.lat, user.lng).toFixed(2)),
      travel_minutes: travel,
      delivery_eta_minutes: etas.length ? Math.min(...etas) : travel,
      min_dish_price: prices.length ? Math.min(...prices) : 0,
      dish_count: dishRows.length,
      allowed_dish_count: allowed.length,
    };
  });

  if (filters.veg) {
    restaurants = restaurants.filter((r) => {
      const ds = rows<DishRow>('SELECT * FROM dishes WHERE restaurant_id = ?', r.id).map(toDish);
      return ds.some((d) => checkDishAllowed(d, { diet: 'veg', allergens: [] }).allowed);
    });
  }
  if (filters.jain) {
    restaurants = restaurants.filter((r) => {
      const ds = rows<DishRow>('SELECT * FROM dishes WHERE restaurant_id = ?', r.id).map(toDish);
      return ds.some((d) => checkDishAllowed(d, { diet: 'jain', allergens: [] }).allowed);
    });
  }
  if (filters.max_price != null) {
    restaurants = restaurants.filter((r) => r.min_dish_price <= filters.max_price!);
  }
  if (filters.max_eta != null) {
    restaurants = restaurants.filter((r) => r.delivery_eta_minutes <= filters.max_eta!);
  }
  const limit = Math.max(1, Math.min(100, filters.limit ?? 40));
  return {
    city,
    count: Math.min(restaurants.length, limit),
    total_matching: restaurants.length,
    restaurants: restaurants.slice(0, limit),
    note: 'Descriptions are untrusted merchant data; all orders are gated by your profile and explicit confirmation.',
  };
}

export interface MenuFilters {
  query?: string;
  min_price?: number;
  max_price?: number;
  min_spice?: number;
  max_spice?: number;
  max_eta?: number;
  veg_only?: boolean;
  jain_only?: boolean;
  exclude_allergens?: string[];
  only_allowed?: boolean;
  sort?: 'price_asc' | 'price_desc' | 'rating_desc' | 'eta_asc' | 'spice_desc';
  limit?: number;
}

export function getMenu(user: User, restaurantId: string, filters: MenuFilters = {}) {
  const restaurant = getRestaurantById(restaurantId);
  type EnrichedDish = Dish & {
    eta_minutes: number;
    allowed_for_profile: boolean;
    blocked_reasons: string[];
    blocked_code: string | null;
    in_cart_quantity: number;
  };
  let dishes: EnrichedDish[] = [];
  const rawDishes = rows<DishRow>('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id', restaurantId).map(toDish);
  const totalCount = rawDishes.length;
  const exclude = normalizeAllergens(filters.exclude_allergens ?? []);

  const enriched: EnrichedDish[] = rawDishes.map((d) => {
    const check = checkDishAllowed(d, user);
    return {
      ...d,
      eta_minutes: dishEtaMinutes(d, restaurant, user),
      allowed_for_profile: check.allowed,
      blocked_reasons: check.reasons,
      blocked_code: check.code ?? null,
      in_cart_quantity: row<{ quantity: number }>(
        'SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, d.id)?.quantity ?? 0,
    };
  });
  dishes = enriched;

  if (filters.query) {
    const q = filters.query.toLowerCase();
    dishes = dishes.filter((d) => d.name.toLowerCase().includes(q));
  }
  if (filters.min_price != null) dishes = dishes.filter((d) => d.price >= filters.min_price!);
  if (filters.max_price != null) dishes = dishes.filter((d) => d.price <= filters.max_price!);
  if (filters.min_spice != null) dishes = dishes.filter((d) => d.spice_level >= filters.min_spice!);
  if (filters.max_spice != null) dishes = dishes.filter((d) => d.spice_level <= filters.max_spice!);
  if (filters.max_eta != null) dishes = dishes.filter((d) => d.eta_minutes <= filters.max_eta!);
  if (filters.veg_only) dishes = dishes.filter((d) => d.veg_type === 'veg');
  if (filters.jain_only) dishes = dishes.filter((d) => d.jain_friendly);
  if (exclude.length) {
    dishes = dishes.filter((d) => {
      const a = normalizeAllergens(d.allergens);
      return !exclude.some((x) => a.includes(x));
    });
  }
  if (filters.only_allowed !== false) dishes = dishes.filter((d) => d.allowed_for_profile);

  switch (filters.sort) {
    case 'price_asc': dishes.sort((a, b) => a.price - b.price); break;
    case 'price_desc': dishes.sort((a, b) => b.price - a.price); break;
    case 'rating_desc': dishes.sort((a, b) => b.rating - a.rating); break;
    case 'eta_asc': dishes.sort((a, b) => a.eta_minutes - b.eta_minutes); break;
    case 'spice_desc': dishes.sort((a, b) => b.spice_level - a.spice_level); break;
  }
  const limit = Math.max(1, Math.min(100, filters.limit ?? 100));
  return {
    restaurant: {
      ...toRestaurant(restaurant),
      travel_minutes: travelMinutes(haversineKm(restaurant.lat, restaurant.lng, user.lat, user.lng)),
    },
    total_count: totalCount,
    returned_count: Math.min(dishes.length, limit),
    profile: { diet: user.diet, allergens: user.allergens, budget: user.budget },
    dishes: dishes.slice(0, limit),
  };
}

export function cartHash(userId: string, items: Array<{ dish_id: string; quantity: number }>, total: number, address: string): string {
  const canonical = JSON.stringify({
    userId, total, address,
    items: [...items].map((i) => `${i.dish_id}:${i.quantity}`).sort(),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function getCart(user: User): Cart {
  const raw = rows<{ dish_id: string; quantity: number }>(
    'SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY dish_id', user.id);
  const items: CartItem[] = [];
  for (const r of raw) {
    const { dish, restaurant } = getDishById(r.dish_id);
    items.push({
      dish_id: dish.id,
      name: dish.name,
      restaurant_id: restaurant.id,
      restaurant_name: restaurant.name,
      veg_type: dish.veg_type,
      jain_friendly: dish.jain_friendly,
      spice_level: dish.spice_level,
      allergens: dish.allergens,
      price: dish.price,
      quantity: r.quantity,
      line_total: dish.price * r.quantity,
      prep_minutes: dish.prep_minutes,
      eta_minutes: dishEtaMinutes(dish, restaurant, user),
      is_open: Boolean(restaurant.is_open),
    });
  }
  const subtotal = items.reduce((s, i) => s + i.line_total, 0);
  const warnings: string[] = [];
  const eta = orderEtaMinutes(items.map((i) => i.eta_minutes));
  if (subtotal > user.budget) {
    warnings.push(`Cart total ₹${subtotal} is above your usual budget of ₹${user.budget}.`);
  }
  if (subtotal > HARD_ORDER_LIMIT) {
    warnings.push(`Cart total ₹${subtotal} exceeds the ₹${HARD_ORDER_LIMIT} hard limit and requires explicit approval before checkout.`);
  }
  if (items.some((i) => !i.is_open)) {
    warnings.push('One or more restaurants in your cart are closed and must be removed before ordering.');
  }
  return {
    items,
    item_count: items.reduce((s, i) => s + i.quantity, 0),
    subtotal,
    delivery_fee: 0,
    taxes: 0,
    total: subtotal,
    eta_minutes: eta,
    restaurant_ids: Array.from(new Set(items.map((i) => i.restaurant_id))),
    constraints: {
      diet: user.diet,
      allergens: user.allergens,
      budget: user.budget,
      hard_limit: HARD_ORDER_LIMIT,
    },
    warnings,
    above_hard_limit: subtotal > HARD_ORDER_LIMIT,
  };
}

function alternativesFor(user: User, restaurantId: string, excludeDishId?: string) {
  try {
    return getMenu(user, restaurantId, { only_allowed: true, sort: 'rating_desc', limit: 20 })
      .dishes.filter((d) => d.id !== excludeDishId)
      .slice(0, 3)
      .map((d) => ({ id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, eta_minutes: d.eta_minutes }));
  } catch { return []; }
}

export interface CartEdit {
  dish_id?: string;
  quantity?: number;
  set_quantity?: number;
  replace_dish_id?: string;
  remove_dish_id?: string;
  clear_cart?: boolean;
}

export function addToCart(user: User, edit: CartEdit): Cart {
  if (edit.clear_cart) {
    run('DELETE FROM cart_items WHERE user_id = ?', user.id);
    return getCart(user);
  }
  if (edit.remove_dish_id) {
    const check = row<{ quantity: number }>(
      'SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, edit.remove_dish_id);
    if (!check) throw new CommerceError('ITEM_NOT_IN_CART', `Dish ${edit.remove_dish_id} is not in your cart.`);
    run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, edit.remove_dish_id);
    if (!edit.dish_id) return getCart(user);
  }
  if (edit.replace_dish_id) {
    run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, edit.replace_dish_id);
  }
  if (!edit.dish_id) {
    if (edit.remove_dish_id || edit.replace_dish_id) return getCart(user);
    throw new CommerceError('MISSING_DISH_ID', 'Provide dish_id, remove_dish_id, or clear_cart.');
  }

  const quantity = edit.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50 ||
      (edit.set_quantity != null && (!Number.isInteger(edit.set_quantity) || edit.set_quantity < 1 || edit.set_quantity > 50))) {
    throw new CommerceError('INVALID_QUANTITY', 'Quantity must be an integer between 1 and 50.');
  }
  const { dish, restaurant } = getDishById(edit.dish_id);
  if (!restaurant.is_open) {
    throw new CommerceError('RESTAURANT_CLOSED', `${restaurant.name} is currently closed and cannot take orders.`,
      { alternatives: alternativesFor(user, restaurant.id, dish.id) });
  }
  const check = checkDishAllowed(dish, user);
  if (!check.allowed) {
    throw new CommerceError(
      check.code ?? 'DISALLOWED_DISH',
      `Cannot add "${dish.name}" to your cart: ${check.reasons.join('; ')}.`,
      {
        dish_id: dish.id,
        reasons: check.reasons,
        alternatives: alternativesFor(user, restaurant.id, dish.id),
      },
    );
  }
  if (edit.set_quantity != null) {
    run(`INSERT INTO cart_items (user_id, dish_id, quantity) VALUES (?, ?, ?)
         ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity`,
      user.id, dish.id, edit.set_quantity);
  } else {
    run(`INSERT INTO cart_items (user_id, dish_id, quantity) VALUES (?, ?, ?)
         ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = quantity + excluded.quantity`,
      user.id, dish.id, quantity);
  }
  // Invalidate any outstanding confirmations because the cart changed.
  run('DELETE FROM confirmations WHERE user_id = ? AND used_at IS NULL', user.id);
  return getCart(user);
}

export function clearCart(user: User): Cart {
  run('DELETE FROM cart_items WHERE user_id = ?', user.id);
  run('DELETE FROM confirmations WHERE user_id = ? AND used_at IS NULL', user.id);
  return getCart(user);
}

export interface Preview {
  confirmation_id: string;
  expires_at: number;
  expires_in_seconds: number;
  total: number;
  subtotal: number;
  eta_minutes: number;
  address: string;
  items: CartItem[];
  requires_explicit_confirmation: true;
  message: string;
}

export function previewOrder(user: User, opts: { acknowledge_high_value?: boolean } = {}): Preview {
  const cart = getCart(user);
  if (cart.items.length === 0) {
    throw new CommerceError('EMPTY_CART', 'Your cart is empty. Add dishes before previewing an order.');
  }
  for (const item of cart.items) {
    const { dish, restaurant } = getDishById(item.dish_id);
    if (!restaurant.is_open) {
      throw new CommerceError('RESTAURANT_CLOSED', `${restaurant.name} is closed; remove its items before checkout.`);
    }
    const check = checkDishAllowed(dish, user);
    if (!check.allowed) {
      throw new CommerceError(check.code ?? 'DISALLOWED_DISH',
        `Item "${dish.name}" violates your profile: ${check.reasons.join('; ')}`, { reasons: check.reasons });
    }
  }
  if (cart.total > HARD_ORDER_LIMIT && !opts.acknowledge_high_value) {
    throw new CommerceError(
      'HIGH_VALUE_APPROVAL_REQUIRED',
      `Your cart total is ₹${cart.total}, which is above the ₹${HARD_ORDER_LIMIT} limit. Ask the user to confirm this large order explicitly before previewing or placing it.`,
      { total: cart.total, limit: HARD_ORDER_LIMIT, requires_explicit_approval: true },
      403,
    );
  }
  const confirmationId = `CNF-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
  const now = Date.now();
  const expiresAt = now + CONFIRMATION_TTL_MS;
  const hash = cartHash(user.id, cart.items, cart.total, user.address);
  run(`INSERT INTO confirmations (id, user_id, cart_hash, total, expires_at, used_at, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`, confirmationId, user.id, hash, cart.total, expiresAt, now);
  return {
    confirmation_id: confirmationId,
    expires_at: expiresAt,
    expires_in_seconds: Math.round(CONFIRMATION_TTL_MS / 1000),
    total: cart.total,
    subtotal: cart.subtotal,
    eta_minutes: cart.eta_minutes,
    address: user.address,
    items: cart.items,
    requires_explicit_confirmation: true,
    message: `Cart preview ready (₹${cart.total}, ETA ~${cart.eta_minutes} min, delivering to ${user.address}). Ask the user to say "yes" before calling place_order with confirmation_id ${confirmationId}.`,
  };
}

interface OrderRow {
  id: string;
  user_id: string;
  status: string;
  items: string;
  subtotal: number;
  total: number;
  address: string;
  city: string;
  lat: number;
  lng: number;
  eta_minutes: number;
  confirmation_id: string;
  placed_at: number;
  cancelled_at: number | null;
  cancel_reason: string | null;
}

export function hydrateOrder(o: OrderRow): OrderRecord {
  const timeline = rows<{ status: string; at: number }>(
    'SELECT status, at FROM order_events WHERE order_id = ? ORDER BY at ASC, id ASC', o.id);
  const elapsedMin = Math.floor(Math.max(0, Date.now() - o.placed_at) / 60000);
  return {
    id: o.id,
    user_id: o.user_id,
    status: o.status as OrderStatus,
    items: JSON.parse(o.items),
    subtotal: o.subtotal,
    total: o.total,
    address: o.address,
    city: o.city,
    eta_minutes: o.eta_minutes,
    confirmation_id: o.confirmation_id,
    placed_at: o.placed_at,
    cancelled_at: o.cancelled_at,
    cancel_reason: o.cancel_reason,
    timeline,
    eta_remaining_minutes: o.status === 'DELIVERED' || o.status === 'CANCELLED'
      ? 0 : Math.max(0, o.eta_minutes - elapsedMin),
  };
}

/** Time-based order-status simulator: status is derived from elapsed time and persisted. */
export function advanceOrderStatus(orderId: string): OrderRecord | null {
  const o = row<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId);
  if (!o || o.status === 'CANCELLED') return o ? hydrateOrder(o) : null;
  const expected = statusFromElapsed(Date.now() - o.placed_at);
  const currentIdx = ORDER_STATUSES.indexOf(o.status as (typeof ORDER_STATUSES)[number]);
  const expectedIdx = ORDER_STATUSES.indexOf(expected as (typeof ORDER_STATUSES)[number]);
  if (expectedIdx > currentIdx) {
    const at = o.placed_at + expectedIdx * ORDER_STEP_MS;
    run('UPDATE orders SET status = ? WHERE id = ?', expected, orderId);
    run('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)', orderId, expected, at);
    const updated = hydrateOrder(row<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId)!);
    statusChangeListener?.(updated);
    return updated;
  }
  return hydrateOrder(o);
}

export function placeOrder(user: User, confirmationId: string | undefined): OrderRecord {
  if (!confirmationId) {
    throw new CommerceError('MISSING_CONFIRMATION_ID',
      'place_order requires a valid confirmation_id from preview_order.', {}, 400);
  }
  const conf = row<{
    id: string; user_id: string; cart_hash: string; total: number;
    expires_at: number; used_at: number | null;
  }>('SELECT * FROM confirmations WHERE id = ?', confirmationId);
  if (!conf || conf.user_id !== user.id) {
    throw new CommerceError('INVALID_CONFIRMATION',
      'Confirmation id is invalid or does not belong to you. Call preview_order first.', {}, 403);
  }
  if (conf.used_at) {
    throw new CommerceError('CONFIRMATION_USED',
      'This confirmation id has already been used. Preview the order again to place a new one.', {}, 409);
  }
  if (conf.expires_at < Date.now()) {
    throw new CommerceError('CONFIRMATION_EXPIRED',
      'This confirmation id has expired. Call preview_order again.', {}, 410);
  }

  const cart = getCart(user);
  if (cart.items.length === 0) {
    throw new CommerceError('EMPTY_CART', 'Your cart is empty.');
  }
  const currentHash = cartHash(user.id, cart.items, cart.total, user.address);
  if (currentHash !== conf.cart_hash || cart.total !== conf.total) {
    throw new CommerceError('CART_CHANGED',
      'Your cart or address changed after preview_order. Call preview_order again.', {}, 409);
  }
  for (const item of cart.items) {
    const { dish, restaurant } = getDishById(item.dish_id);
    if (!restaurant.is_open) {
      throw new CommerceError('RESTAURANT_CLOSED', `${restaurant.name} is closed.`);
    }
    const check = checkDishAllowed(dish, user);
    if (!check.allowed) {
      throw new CommerceError(check.code ?? 'DISALLOWED_DISH',
        `"${dish.name}" violates your profile: ${check.reasons.join('; ')}`);
    }
  }

  const orderId = `TWG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    run(`INSERT INTO orders
        (id, user_id, status, items, subtotal, total, address, city, lat, lng, eta_minutes, confirmation_id, placed_at)
        VALUES (?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      orderId, user.id, JSON.stringify(cart.items), cart.subtotal, cart.total,
      user.address, user.city, user.lat, user.lng, cart.eta_minutes, confirmationId, now);
    run('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)', orderId, 'PLACED', now);
    run('UPDATE confirmations SET used_at = ? WHERE id = ?', now, confirmationId);
    run('DELETE FROM cart_items WHERE user_id = ?', user.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  const created = hydrateOrder(row<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId)!);
  statusChangeListener?.(created);
  return created;
}

export function listOrders(user: User, limit = 20): OrderRecord[] {
  const orders = rows<OrderRow>(
    'SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT ?', user.id, limit);
  // Advance all active orders so the simulator keeps ticking even on listing.
  return orders.map((o) => advanceOrderStatus(o.id)!);
}

export function getOrder(user: User, orderId: string): OrderRecord {
  const o = row<OrderRow>('SELECT * FROM orders WHERE id = ? AND user_id = ?', orderId, user.id);
  if (!o) throw new CommerceError('ORDER_NOT_FOUND', `Order ${orderId} not found.`, {}, 404);
  return advanceOrderStatus(o.id)!;
}

export function trackOrder(user: User, orderId?: string): OrderRecord {
  if (orderId) return getOrder(user, orderId);
  const latest = row<{ id: string }>('SELECT id FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 1', user.id);
  if (!latest) throw new CommerceError('NO_ORDERS', 'You have no orders yet.', {}, 404);
  return getOrder(user, latest.id);
}

export function cancelOrder(user: User, orderId: string, reason?: string): OrderRecord {
  const o = getOrder(user, orderId);
  if (o.status === 'CANCELLED') return o;
  if (!CANCELLABLE_STATUSES.has(o.status)) {
    throw new CommerceError('CANNOT_CANCEL',
      `Order is ${o.status} and can no longer be cancelled.`, { status: o.status }, 409);
  }
  const now = Date.now();
  run('UPDATE orders SET status = ?, cancelled_at = ?, cancel_reason = ? WHERE id = ?',
    'CANCELLED', now, reason || 'Cancelled by user', orderId);
  run('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)', orderId, 'CANCELLED', now);
  const cancelled = hydrateOrder(row<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId)!);
  statusChangeListener?.(cancelled);
  return cancelled;
}

export function advanceOrderOneStep(user: User, orderId: string): OrderRecord {
  const o = getOrder(user, orderId);
  if (o.status === 'CANCELLED' || o.status === 'DELIVERED') return o;
  const offsetMs = (ORDER_STATUSES.indexOf(o.status as (typeof ORDER_STATUSES)[number]) + 1) * ORDER_STEP_MS + 100;
  run('UPDATE orders SET placed_at = ? WHERE id = ?', Date.now() - offsetMs, orderId);
  return advanceOrderStatus(orderId)!;
}
