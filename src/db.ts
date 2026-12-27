/**
 * Database layer with two interchangeable backends:
 *
 *  - Local / default: Node's built-in `node:sqlite` (synchronous, zero native deps).
 *  - Remote / serverless: Turso/libSQL over HTTP (`@libsql/client/web`) when
 *    TURSO_DATABASE_URL + TURSO_AUTH_TOKEN are configured. This keeps users,
 *    carts, confirmations and orders durable across Vercel Function instances.
 *
 * On Vercel without a remote database the local file falls back to `/tmp`
 * (the only writable directory), which is ephemeral per instance.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type Client, type InStatement } from '@libsql/client/web';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

const RAW_REMOTE_URL = (
  process.env.TURSO_DATABASE_URL ||
  process.env.TWIGGY_DATABASE_URL ||
  process.env.LIBSQL_URL ||
  ''
).trim();
// Turso dashboards may hand out `turso://` URLs; @libsql/client speaks `libsql://`
// (Hrana over HTTP), so normalise the scheme for the libSQL web client.
const REMOTE_URL = RAW_REMOTE_URL.replace(/^turso:\/\//i, 'libsql://');
const REMOTE_TOKEN = (
  process.env.TURSO_AUTH_TOKEN ||
  process.env.TWIGGY_DB_TOKEN ||
  process.env.LIBSQL_AUTH_TOKEN ||
  ''
).trim();

/** True when a remote libSQL/Turso database is configured. */
export const IS_REMOTE_DB = /^(libsql|https?|wss?):\/\//i.test(REMOTE_URL);

if (RAW_REMOTE_URL && !IS_REMOTE_DB) {
  console.warn(`[db] Ignoring unsupported remote database URL scheme (${RAW_REMOTE_URL.split(':')[0]}://). Using local SQLite.`);
}

/** Where the local SQLite file lives when no remote DB is configured. */
export const LOCAL_DB_PATH =
  process.env.TWIGGY_DB_PATH ||
  (process.env.VERCEL ? '/tmp/twiggy.db' : path.join(ROOT_DIR, 'data', 'twiggy.db'));

let localDb: DatabaseSync | null = null;
let remoteClient: Client | null = null;

function getLocalDb(): DatabaseSync {
  if (!localDb) {
    fs.mkdirSync(path.dirname(LOCAL_DB_PATH), { recursive: true });
    localDb = new DatabaseSync(LOCAL_DB_PATH);
    localDb.exec('PRAGMA journal_mode = WAL;');
    localDb.exec('PRAGMA foreign_keys = ON;');
  }
  return localDb;
}

function getRemoteClient(): Client {
  if (!remoteClient) {
    if (!IS_REMOTE_DB) throw new Error('Remote database URL is not configured');
    remoteClient = createClient({ url: REMOTE_URL, authToken: REMOTE_TOKEN || undefined });
  }
  return remoteClient;
}

function normalizeArgs(params: unknown[]): unknown[] {
  return params.map((p) => (p === undefined ? null : p));
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE,
    password_hash TEXT,
    phone TEXT,
    address TEXT NOT NULL,
    city TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    diet TEXT NOT NULL DEFAULT 'veg',
    allergens TEXT NOT NULL DEFAULT '[]',
    default_budget INTEGER NOT NULL DEFAULT 500,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS city_centers (
    city TEXT PRIMARY KEY,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    address TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS restaurants (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    cuisine TEXT NOT NULL,
    description TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    rating REAL NOT NULL,
    open_hours TEXT NOT NULL,
    is_open INTEGER NOT NULL,
    price_band INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dishes (
    id TEXT PRIMARY KEY,
    restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
    name TEXT NOT NULL,
    veg_type TEXT NOT NULL,
    jain_friendly INTEGER NOT NULL,
    spice_level INTEGER NOT NULL,
    allergens TEXT NOT NULL,
    price INTEGER NOT NULL,
    prep_minutes INTEGER NOT NULL,
    rating REAL NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
  CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);

  CREATE TABLE IF NOT EXISTS cart_items (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    dish_id TEXT NOT NULL REFERENCES dishes(id),
    quantity INTEGER NOT NULL,
    PRIMARY KEY (user_id, dish_id)
  );

  CREATE TABLE IF NOT EXISTS confirmations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cart_hash TEXT NOT NULL,
    total INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    items TEXT NOT NULL,
    subtotal INTEGER NOT NULL,
    total INTEGER NOT NULL,
    address TEXT NOT NULL,
    city TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    eta_minutes INTEGER NOT NULL,
    confirmation_id TEXT NOT NULL,
    placed_at INTEGER NOT NULL,
    cancelled_at INTEGER,
    cancel_reason TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at DESC);

  CREATE TABLE IF NOT EXISTS order_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS group_links (
    code TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
`;

const SCHEMA_STATEMENTS = SCHEMA_SQL.split(';')
  .map((s) => s.trim())
  .filter(Boolean);

let schemaPromise: Promise<void> | null = null;

export function initSchema(): Promise<void> {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      if (IS_REMOTE_DB) {
        console.log('[db] Using remote libSQL/Turso database');
        const client = getRemoteClient();
        await client.batch(SCHEMA_STATEMENTS.map((sql) => ({ sql })), 'write');
      } else {
        console.log(`[db] Using local SQLite at ${LOCAL_DB_PATH}`);
        getLocalDb().exec(SCHEMA_SQL);
      }
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

export interface DbStatement {
  sql: string;
  args?: unknown[];
}

export interface DbRunResult {
  rowsAffected: number;
}

/** Run a SELECT and return all rows as plain objects. */
export async function rows<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
  if (IS_REMOTE_DB) {
    const rs = await getRemoteClient().execute({ sql, args: normalizeArgs(params) as never[] });
    return rs.rows.map((r) => ({ ...r })) as unknown as T[];
  }
  return getLocalDb().prepare(sql).all(...(params as never[])) as unknown as T[];
}

/** Run a SELECT and return the first row (or undefined). */
export async function row<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
  if (IS_REMOTE_DB) {
    const rs = await getRemoteClient().execute({ sql, args: normalizeArgs(params) as never[] });
    const first = rs.rows[0];
    return first ? ({ ...first } as unknown as T) : undefined;
  }
  return getLocalDb().prepare(sql).get(...(params as never[])) as unknown as T | undefined;
}

/** Run a single write statement. */
export async function run(sql: string, ...params: unknown[]): Promise<DbRunResult> {
  if (IS_REMOTE_DB) {
    const rs = await getRemoteClient().execute({ sql, args: normalizeArgs(params) as never[] });
    return { rowsAffected: Number(rs.rowsAffected ?? 0) };
  }
  const res = getLocalDb().prepare(sql).run(...(params as never[]));
  return { rowsAffected: Number(res.changes ?? 0) };
}

/**
 * Execute a group of statements atomically. On remote libSQL this is a single
 * HTTP batch executed in a write transaction; locally it is BEGIN IMMEDIATE … COMMIT.
 */
export async function batch(statements: DbStatement[], mode: 'read' | 'write' = 'write'): Promise<DbRunResult[]> {
  if (statements.length === 0) return [];
  if (IS_REMOTE_DB) {
    const stmts: InStatement[] = statements.map((s) => ({
      sql: s.sql,
      args: normalizeArgs(s.args ?? []) as never[],
    }));
    const results = await getRemoteClient().batch(stmts, mode);
    return results.map((rs) => ({ rowsAffected: Number(rs.rowsAffected ?? 0) }));
  }
  const db = getLocalDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out: DbRunResult[] = [];
    for (const s of statements) {
      const res = db.prepare(s.sql).run(...normalizeArgs(s.args ?? []) as never[]);
      out.push({ rowsAffected: Number(res.changes ?? 0) });
    }
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
