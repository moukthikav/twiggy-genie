import crypto from 'node:crypto';
import { batch, row, rows, run } from './db.js';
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
  type VegType,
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

function cartItemToDish(item: CartItem): Dish {
  return {
    id: item.dish_id,
    restaurant_id: item.restaurant_id,
    name: item.name,
    veg_type: item.veg_type as VegType,
    jain_friendly: item.jain_friendly,
    spice_level: item.spice_level,
    allergens: item.allergens,
    price: item.price,
    prep_minutes: item.prep_minutes,
    rating: 0,
  };
}

async function getRestaurantById(id: string): Promise<RestaurantRow> {
  const r = await row<RestaurantRow>('SELECT * FROM restaurants WHERE id = ?', id);
  if (!r) throw new CommerceError('RESTAURANT_NOT_FOUND', `Restaurant ${id} not found.`, {}, 404);
  return r;
}

async function getDishById(id: string): Promise<{ dish: Dish; restaurant: RestaurantRow }> {
  const d = await row<DishRow>('SELECT * FROM dishes WHERE id = ?', id);
  if (!d) throw new CommerceError('DISH_NOT_FOUND', `Dish ${id} not found.`, {}, 404);
  return { dish: toDish(d), restaurant: await getRestaurantById(d.restaurant_id) };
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

export async function searchRestaurants(user: User, filters: RestaurantFilters = {}) {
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
  const restaurantRows = await rows<RestaurantRow>(sql, ...params);

  // One extra query loads every dish for the matching restaurants (avoids N+1 on remote DBs).
  const dishesByRestaurant = new Map<string, Dish[]>();
  if (restaurantRows.length) {
    const ids = restaurantRows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(', ');
    const dishRows = await rows<DishRow>(
      `SELECT * FROM dishes WHERE restaurant_id IN (${placeholders})`, ...ids);
    for (const rowDish of dishRows) {
      const d = toDish(rowDish);
      const list = dishesByRestaurant.get(d.restaurant_id);
      if (list) list.push(d); else dishesByRestaurant.set(d.restaurant_id, [d]);
    }
  }

  let restaurants = restaurantRows.map((r) => {
    const dishRows = dishesByRestaurant.get(r.id) ?? [];
    const distance = haversineKm(r.lat, r.lng, user.lat, user.lng);
    const travel = travelMinutes(distance);
    const etas = dishRows.map((d) => dishEtaMinutes(d, r, user));
    const prices = dishRows.map((d) => d.price);
    const allowed = dishRows.filter((d) => checkDishAllowed(d, user).allowed);
    return {
      ...toRestaurant(r),
      distance_km: Number(distance.toFixed(2)),
      travel_minutes: travel,
      delivery_eta_minutes: etas.length ? Math.min(...etas) : travel,
      min_dish_price: prices.length ? Math.min(...prices) : 0,
      dish_count: dishRows.length,
      allowed_dish_count: allowed.length,
    };
  });

  if (filters.veg) {
    restaurants = restaurants.filter((r) =>
      (dishesByRestaurant.get(r.id) ?? []).some((d) =>
        checkDishAllowed(d, { diet: 'veg', allergens: [] }).allowed));
  }
  if (filters.jain) {
    restaurants = restaurants.filter((r) =>
      (dishesByRestaurant.get(r.id) ?? []).some((d) =>
        checkDishAllowed(d, { diet: 'jain', allergens: [] }).allowed));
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

export async function getMenu(user: User, restaurantId: string, filters: MenuFilters = {}) {
  const restaurant = await getRestaurantById(restaurantId);
  type EnrichedDish = Dish & {
    eta_minutes: number;
    allowed_for_profile: boolean;
    blocked_reasons: string[];
    blocked_code: string | null;
    in_cart_quantity: number;
  };
  const rawDishes = (await rows<DishRow>(
    'SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id', restaurantId)).map(toDish);
  const totalCount = rawDishes.length;
  const exclude = normalizeAllergens(filters.exclude_allergens ?? []);

  const cartQty = new Map<string, number>();
  for (const c of await rows<{ dish_id: string; quantity: number }>(
    'SELECT dish_id, quantity FROM cart_items WHERE user_id = ?', user.id)) {
    cartQty.set(c.dish_id, Number(c.quantity));
  }

  const enriched: EnrichedDish[] = rawDishes.map((d) => {
    const check = checkDishAllowed(d, user);
    return {
      ...d,
      eta_minutes: dishEtaMinutes(d, restaurant, user),
      allowed_for_profile: check.allowed,
      blocked_reasons: check.reasons,
      blocked_code: check.code ?? null,
      in_cart_quantity: cartQty.get(d.id) ?? 0,
    };
  });
  let dishes: EnrichedDish[] = enriched;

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

interface CartJoinRow extends DishRow {
  quantity: number;
  r_name: string;
  r_lat: number;
  r_lng: number;
  r_is_open: number;
}

export async function getCart(user: User): Promise<Cart> {
  // Single joined query for cart items + dishes + restaurants (fast over remote libSQL).
  const raw = await rows<CartJoinRow>(
    `SELECT c.quantity AS quantity,
            d.id AS id, d.restaurant_id AS restaurant_id, d.name AS name, d.veg_type AS veg_type,
            d.jain_friendly AS jain_friendly, d.spice_level AS spice_level, d.allergens AS allergens,
            d.price AS price, d.prep_minutes AS prep_minutes, d.rating AS rating,
            r.name AS r_name, r.lat AS r_lat, r.lng AS r_lng, r.is_open AS r_is_open
       FROM cart_items c
       JOIN dishes d ON d.id = c.dish_id
       JOIN restaurants r ON r.id = d.restaurant_id
      WHERE c.user_id = ?
      ORDER BY c.dish_id`, user.id);
  const items: CartItem[] = raw.map((r) => {
    const dish = toDish(r);
    const quantity = Number(r.quantity);
    return {
      dish_id: dish.id,
      name: dish.name,
      restaurant_id: dish.restaurant_id,
      restaurant_name: r.r_name,
      veg_type: dish.veg_type,
      jain_friendly: dish.jain_friendly,
      spice_level: dish.spice_level,
      allergens: dish.allergens,
      price: dish.price,
      quantity,
      line_total: dish.price * quantity,
      prep_minutes: dish.prep_minutes,
      eta_minutes: dishEtaMinutes(dish, { lat: r.r_lat, lng: r.r_lng }, user),
      is_open: Boolean(r.r_is_open),
    };
  });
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

async function alternativesFor(user: User, restaurantId: string, excludeDishId?: string) {
  try {
    const menu = await getMenu(user, restaurantId, { only_allowed: true, sort: 'rating_desc', limit: 20 });
    return menu.dishes
      .filter((d) => d.id !== excludeDishId)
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

export async function addToCart(user: User, edit: CartEdit): Promise<Cart> {
  if (edit.clear_cart) {
    await run('DELETE FROM cart_items WHERE user_id = ?', user.id);
    await run('DELETE FROM confirmations WHERE user_id = ? AND used_at IS NULL', user.id);
    return getCart(user);
  }
  if (edit.remove_dish_id) {
    const check = await row<{ quantity: number }>(
      'SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, edit.remove_dish_id);
    if (!check) throw new CommerceError('ITEM_NOT_IN_CART', `Dish ${edit.remove_dish_id} is not in your cart.`);
    await run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, edit.remove_dish_id);
    if (!edit.dish_id) {
      await run('DELETE FROM confirmations WHERE user_id = ? AND used_at IS NULL', user.id);
      return getCart(user);
    }
  }
  if (edit.replace_dish_id) {
    await run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, edit.replace_dish_id);
  }
  if (!edit.dish_id) {
    if (edit.remove_dish_id || edit.replace_dish_id) {
      await run('DELETE FROM confirmations WHERE user_id = ? AND used_at IS NULL', user.id);
      return getCart(user);
    }
    throw new CommerceError('MISSING_DISH_ID', 'Provide dish_id, remove_dish_id, or clear_cart.');
  }

  const quantity = edit.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50 ||
      (edit.set_quantity != null && (!Number.isInteger(edit.set_quantity) || edit.set_quantity < 1 || edit.set_quantity > 50))) {
    throw new CommerceError('INVALID_QUANTITY', 'Quantity must be an integer between 1 and 50.');
  }
  const { dish, restaurant } = await getDishById(edit.dish_id);
  if (!restaurant.is_open) {
    throw new CommerceError('RESTAURANT_CLOSED', `${restaurant.name} is currently closed and cannot take orders.`,
      { alternatives: await alternativesFor(user, restaurant.id, dish.id) });
  }
  const check = checkDishAllowed(dish, user);
  if (!check.allowed) {
    throw new CommerceError(
      check.code ?? 'DISALLOWED_DISH',
      `Cannot add "${dish.name}" to your cart: ${check.reasons.join('; ')}.`,
      {
        dish_id: dish.id,
        reasons: check.reasons,
        alternatives: await alternativesFor(user, restaurant.id, dish.id),
      },
    );
  }
  if (edit.set_quantity != null) {
    await run(`INSERT INTO cart_items (user_id, dish_id, quantity) VALUES (?, ?, ?)
         ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity`,
      user.id, dish.id, edit.set_quantity);
  } else {
    await run(`INSERT INTO cart_items (user_id, dish_id, quantity) VALUES (?, ?, ?)
         ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = quantity + excluded.quantity`,
      user.id, dish.id, quantity);
  }
  // Invalidate any outstanding confirmations because the cart changed.
  await run('DELETE FROM confirmations WHERE user_id = ? AND used_at IS NULL', user.id);
  return getCart(user);
}

export async function clearCart(user: User): Promise<Cart> {
  await run('DELETE FROM cart_items WHERE user_id = ?', user.id);
  await run('DELETE FROM confirmations WHERE user_id = ? AND used_at IS NULL', user.id);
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

export async function previewOrder(user: User, opts: { acknowledge_high_value?: boolean } = {}): Promise<Preview> {
  const cart = await getCart(user);
  if (cart.items.length === 0) {
    throw new CommerceError('EMPTY_CART', 'Your cart is empty. Add dishes before previewing an order.');
  }
  for (const item of cart.items) {
    if (!item.is_open) {
      throw new CommerceError('RESTAURANT_CLOSED', `${item.restaurant_name} is closed; remove its items before checkout.`);
    }
    const check = checkDishAllowed(cartItemToDish(item), user);
    if (!check.allowed) {
      throw new CommerceError(check.code ?? 'DISALLOWED_DISH',
        `Item "${item.name}" violates your profile: ${check.reasons.join('; ')}`, { reasons: check.reasons });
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
  await run(`INSERT INTO confirmations (id, user_id, cart_hash, total, expires_at, used_at, created_at)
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

export async function hydrateOrder(o: OrderRow): Promise<OrderRecord> {
  const timeline = await rows<{ status: string; at: number }>(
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
    timeline: timeline.map((t) => ({ status: t.status, at: Number(t.at) })),
    eta_remaining_minutes: o.status === 'DELIVERED' || o.status === 'CANCELLED'
      ? 0 : Math.max(0, o.eta_minutes - elapsedMin),
  };
}

/** Time-based order-status simulator: status is derived from elapsed time and persisted. */
export async function advanceOrderStatus(orderId: string): Promise<OrderRecord | null> {
  const o = await row<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId);
  if (!o || o.status === 'CANCELLED') return o ? hydrateOrder(o) : null;
  const expected = statusFromElapsed(Date.now() - Number(o.placed_at));
  const currentIdx = ORDER_STATUSES.indexOf(o.status as (typeof ORDER_STATUSES)[number]);
  const expectedIdx = ORDER_STATUSES.indexOf(expected as (typeof ORDER_STATUSES)[number]);
  if (expectedIdx > currentIdx) {
    const at = Number(o.placed_at) + expectedIdx * ORDER_STEP_MS;
    // Conditional update prevents duplicate timeline rows if two instances tick at once.
    const upd = await run('UPDATE orders SET status = ? WHERE id = ? AND status = ?', expected, orderId, o.status);
    if (upd.rowsAffected === 1) {
      await run('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)', orderId, expected, at);
      const updated = await hydrateOrder((await row<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId))!);
      statusChangeListener?.(updated);
      return updated;
    }
    const latest = await row<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId);
    return latest ? hydrateOrder(latest) : null;
  }
  return hydrateOrder(o);
}

export async function placeOrder(user: User, confirmationId: string | undefined): Promise<OrderRecord> {
  if (!confirmationId) {
    throw new CommerceError('MISSING_CONFIRMATION_ID',
      'place_order requires a valid confirmation_id from preview_order.', {}, 400);
  }
  interface ConfRow {
    id: string; user_id: string; cart_hash: string; total: number;
    expires_at: number; used_at: number | null;
  }
  const conf = await row<ConfRow>('SELECT * FROM confirmations WHERE id = ?', confirmationId);
  if (!conf || conf.user_id !== user.id) {
    throw new CommerceError('INVALID_CONFIRMATION',
      'Confirmation id is invalid or does not belong to you. Call preview_order first.', {}, 403);
  }
  if (conf.used_at) {
    throw new CommerceError('CONFIRMATION_USED',
      'This confirmation id has already been used. Preview the order again to place a new one.', {}, 409);
  }
  if (Number(conf.expires_at) < Date.now()) {
    throw new CommerceError('CONFIRMATION_EXPIRED',
      'This confirmation id has expired. Call preview_order again.', {}, 410);
  }

  const cart = await getCart(user);
  if (cart.items.length === 0) {
    throw new CommerceError('EMPTY_CART', 'Your cart is empty.');
  }
  const currentHash = cartHash(user.id, cart.items, cart.total, user.address);
  if (currentHash !== conf.cart_hash || cart.total !== Number(conf.total)) {
    throw new CommerceError('CART_CHANGED',
      'Your cart or address changed after preview_order. Call preview_order again.', {}, 409);
  }
  for (const item of cart.items) {
    if (!item.is_open) {
      throw new CommerceError('RESTAURANT_CLOSED', `${item.restaurant_name} is closed.`);
    }
    const check = checkDishAllowed(cartItemToDish(item), user);
    if (!check.allowed) {
      throw new CommerceError(check.code ?? 'DISALLOWED_DISH',
        `"${item.name}" violates your profile: ${check.reasons.join('; ')}`);
    }
  }

  const orderId = `TWG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const now = Date.now();

  // Atomically claim the confirmation. This single conditional UPDATE guarantees a
  // confirmation can only be consumed once, even with concurrent instances.
  const claim = await run(
    `UPDATE confirmations SET used_at = ?
      WHERE id = ? AND user_id = ? AND used_at IS NULL AND expires_at >= ? AND cart_hash = ? AND total = ?`,
    now, confirmationId, user.id, now, currentHash, cart.total);
  if (claim.rowsAffected !== 1) {
    const fresh = await row<ConfRow>('SELECT * FROM confirmations WHERE id = ?', confirmationId);
    if (fresh?.used_at) {
      throw new CommerceError('CONFIRMATION_USED',
        'This confirmation id has already been used. Preview the order again to place a new one.', {}, 409);
    }
    if (fresh && Number(fresh.expires_at) < Date.now()) {
      throw new CommerceError('CONFIRMATION_EXPIRED', 'This confirmation id has expired. Call preview_order again.', {}, 410);
    }
    throw new CommerceError('CART_CHANGED',
      'Your cart or address changed after preview_order. Call preview_order again.', {}, 409);
  }

  try {
    await batch([
      {
        sql: `INSERT INTO orders
              (id, user_id, status, items, subtotal, total, address, city, lat, lng, eta_minutes, confirmation_id, placed_at)
              VALUES (?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [orderId, user.id, JSON.stringify(cart.items), cart.subtotal, cart.total,
          user.address, user.city, user.lat, user.lng, cart.eta_minutes, confirmationId, now],
      },
      { sql: 'INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)', args: [orderId, 'PLACED', now] },
      { sql: 'DELETE FROM cart_items WHERE user_id = ?', args: [user.id] },
    ], 'write');
  } catch (err) {
    // Release the claim so the user can retry with the same confirmation.
    try { await run('UPDATE confirmations SET used_at = NULL WHERE id = ?', confirmationId); } catch { /* ignore */ }
    throw err;
  }

  const created = await hydrateOrder((await row<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId))!);
  statusChangeListener?.(created);
  return created;
}

export async function listOrders(user: User, limit = 20): Promise<OrderRecord[]> {
  const orders = await rows<OrderRow>(
    'SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT ?', user.id, limit);
  // Advance all active orders so the simulator keeps ticking even on listing.
  const out: OrderRecord[] = [];
  for (const o of orders) out.push((await advanceOrderStatus(o.id))!);
  return out;
}

export async function getOrder(user: User, orderId: string): Promise<OrderRecord> {
  const o = await row<OrderRow>('SELECT * FROM orders WHERE id = ? AND user_id = ?', orderId, user.id);
  if (!o) throw new CommerceError('ORDER_NOT_FOUND', `Order ${orderId} not found.`, {}, 404);
  return (await advanceOrderStatus(o.id))!;
}

export async function trackOrder(user: User, orderId?: string): Promise<OrderRecord> {
  if (orderId) return getOrder(user, orderId);
  const latest = await row<{ id: string }>(
    'SELECT id FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 1', user.id);
  if (!latest) throw new CommerceError('NO_ORDERS', 'You have no orders yet.', {}, 404);
  return getOrder(user, latest.id);
}

export async function cancelOrder(user: User, orderId: string, reason?: string): Promise<OrderRecord> {
  const o = await getOrder(user, orderId);
  if (o.status === 'CANCELLED') return o;
  if (!CANCELLABLE_STATUSES.has(o.status)) {
    throw new CommerceError('CANNOT_CANCEL',
      `Order is ${o.status} and can no longer be cancelled.`, { status: o.status }, 409);
  }
  const now = Date.now();
  const upd = await run(
    `UPDATE orders SET status = 'CANCELLED', cancelled_at = ?, cancel_reason = ?
      WHERE id = ? AND status IN ('PLACED','ACCEPTED','PREPARING')`,
    now, reason || 'Cancelled by user', orderId);
  if (upd.rowsAffected === 1) {
    await run('INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)', orderId, 'CANCELLED', now);
  }
  const cancelled = await hydrateOrder((await row<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId))!);
  if (upd.rowsAffected === 1) statusChangeListener?.(cancelled);
  return cancelled;
}

export async function advanceOrderOneStep(user: User, orderId: string): Promise<OrderRecord> {
  const o = await getOrder(user, orderId);
  if (o.status === 'CANCELLED' || o.status === 'DELIVERED') return o;
  const offsetMs = (ORDER_STATUSES.indexOf(o.status as (typeof ORDER_STATUSES)[number]) + 1) * ORDER_STEP_MS + 100;
  await run('UPDATE orders SET placed_at = ? WHERE id = ?', Date.now() - offsetMs, orderId);
  return (await advanceOrderStatus(orderId))!;
}
