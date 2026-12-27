import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { row, run } from './db.js';
import { normalizeAllergens, normalizeDiet, type Diet, type UserProfile } from './policy.js';

export interface UserRow {
  id: string;
  name: string;
  email: string | null;
  password_hash: string | null;
  phone: string | null;
  address: string;
  city: string;
  lat: number;
  lng: number;
  diet: string;
  allergens: string;
  default_budget: number;
  created_at: string;
}

export interface User extends UserProfile {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  address: string;
  city: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  budget: number;
  created_at: string;
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return expected.length === derived.length && crypto.timingSafeEqual(expected, derived);
}

export function toUser(u: UserRow): User {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
    address: u.address,
    city: u.city,
    lat: u.lat,
    lng: u.lng,
    diet: normalizeDiet(u.diet),
    allergens: normalizeAllergens(JSON.parse(u.allergens || '[]')),
    budget: u.default_budget,
    created_at: u.created_at,
  };
}

export async function createSession(userId: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  await run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    hashToken(token), userId, now, now + SESSION_TTL_MS);
  return token;
}

export async function userFromToken(token: string | undefined | null): Promise<User | null> {
  if (!token) return null;
  const session = await row<{ user_id: string; expires_at: number }>(
    'SELECT user_id, expires_at FROM sessions WHERE token_hash = ?', hashToken(token));
  if (!session || session.expires_at < Date.now()) return null;
  const u = await row<UserRow>('SELECT * FROM users WHERE id = ?', session.user_id);
  return u ? toUser(u) : null;
}

export function bearerToken(req: Request): string | null {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export interface AuthedRequest extends Request {
  user?: User;
}

export async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const token = bearerToken(req);
    const user = await userFromToken(token);
    if (!user) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: 'Valid bearer token required.' });
      return;
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

const DEFAULT_ADDRESS_BY_CITY: Record<string, { address: string; lat: number; lng: number }> = {
  Bengaluru: { address: 'MG Road, Bengaluru', lat: 12.975, lng: 77.606 },
  Mumbai: { address: 'Colaba Causeway, Mumbai', lat: 19.06, lng: 72.878 },
  Delhi: { address: 'Connaught Place, Delhi', lat: 28.632, lng: 77.219 },
  Hyderabad: { address: 'Banjara Hills, Hyderabad', lat: 17.415, lng: 78.448 },
  Chennai: { address: 'T. Nagar, Chennai', lat: 13.041, lng: 80.234 },
  Pune: { address: 'Koregaon Park, Pune', lat: 18.536, lng: 73.895 },
};

export async function locationForCity(city: string): Promise<{ address: string; lat: number; lng: number }> {
  const center = await row<{ city: string; lat: number; lng: number; address: string }>(
    'SELECT * FROM city_centers WHERE city = ?', city);
  if (center) return { address: center.address, lat: center.lat, lng: center.lng };
  return DEFAULT_ADDRESS_BY_CITY[city] || DEFAULT_ADDRESS_BY_CITY.Bengaluru;
}

export async function createUser(input: {
  name?: string;
  email?: string | null;
  password?: string | null;
  phone?: string | null;
  address?: string;
  city?: string;
  lat?: number;
  lng?: number;
  diet?: string;
  allergens?: string[];
  budget?: number;
}): Promise<{ user: User; token: string }> {
  const id = `U-${crypto.randomUUID().slice(0, 12)}`;
  const city = input.city || 'Bengaluru';
  const loc = await locationForCity(city);
  const diet = normalizeDiet(input.diet);
  const allergens = normalizeAllergens(input.allergens ?? []);
  const budget = Number.isFinite(Number(input.budget)) ? Number(input.budget) : 500;
  const address = input.address || loc.address;
  const lat = Number.isFinite(Number(input.lat)) ? Number(input.lat) : loc.lat;
  const lng = Number.isFinite(Number(input.lng)) ? Number(input.lng) : loc.lng;

  await run(`INSERT INTO users
       (id, name, email, password_hash, phone, address, city, lat, lng, diet, allergens, default_budget)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.name || 'Twiggy User',
    input.email ?? null,
    input.password ? hashPassword(input.password) : null,
    input.phone ?? null,
    address, city, lat, lng, diet, JSON.stringify(allergens), budget,
  );
  const u = await row<UserRow>('SELECT * FROM users WHERE id = ?', id);
  if (!u) throw new Error('USER_CREATE_FAILED');
  const token = await createSession(id);
  return { user: toUser(u), token };
}

export async function updateProfile(userId: string, patch: {
  name?: string;
  address?: string;
  city?: string;
  lat?: number;
  lng?: number;
  diet?: string;
  allergens?: string[];
  default_budget?: number;
  budget?: number;
  phone?: string;
}): Promise<User> {
  const existing = await row<UserRow>('SELECT * FROM users WHERE id = ?', userId);
  if (!existing) throw new Error('USER_NOT_FOUND');
  const city = patch.city ?? existing.city;
  const loc = patch.city && !patch.lat ? await locationForCity(city) : null;
  await run(`UPDATE users SET
       name = ?, address = ?, city = ?, lat = ?, lng = ?, diet = ?, allergens = ?,
       default_budget = ?, phone = ? WHERE id = ?`,
    patch.name ?? existing.name,
    patch.address ?? (loc ? loc.address : existing.address),
    city,
    patch.lat ?? (loc ? loc.lat : existing.lat),
    patch.lng ?? (loc ? loc.lng : existing.lng),
    patch.diet ? normalizeDiet(patch.diet) : existing.diet,
    patch.allergens ? JSON.stringify(normalizeAllergens(patch.allergens)) : existing.allergens,
    patch.default_budget ?? patch.budget ?? existing.default_budget,
    patch.phone ?? existing.phone,
    userId,
  );
  const updated = await row<UserRow>('SELECT * FROM users WHERE id = ?', userId);
  if (!updated) throw new Error('USER_NOT_FOUND');
  return toUser(updated);
}
