/**
 * Real remote MCP client smoke test (Streamable HTTP + bearer auth).
 * Usage: node scripts/mcp-smoke.mjs [baseUrl]
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = process.argv[2] || process.env.TWIGGY_URL || 'http://localhost:3000';

async function evalToken(profile) {
  const res = await fetch(`${BASE}/api/eval/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile),
  });
  if (!res.ok) throw new Error(`eval token failed: ${res.status} ${await res.text()}`);
  return (await res.json()).token;
}

async function connect(token) {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'twiggy-smoke', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  return r.structuredContent ?? JSON.parse(r.content.find((c) => c.type === 'text').text);
}

function assert(cond, msg) { if (!cond) throw new Error('ASSERT FAILED: ' + msg); }

const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
const { client, transport } = await connect(token);

try {
  // 1. Auth rejection without a token
  const unauth = await fetch(`${BASE}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert(unauth.status === 401, 'unauthenticated /mcp must be 401');

  // 2. Tool list & typed schemas
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  const expected = ['add_to_cart', 'cancel_order', 'get_menu', 'place_order',
    'preview_order', 'search_restaurants', 'track_order', 'view_cart'];
  assert(JSON.stringify(names) === JSON.stringify(expected), `tools: ${names}`);
  assert(tools.every((t) => t.inputSchema && t.outputSchema), 'all tools need input + output schemas');
  console.log('✓ 8 tools with typed input/output schemas; unauthenticated access blocked');

  // 3. Search, ETA, closed restaurants, injection sanitization
  const search = await call(client, 'search_restaurants', { city: 'Bengaluru', max_eta: 30 });
  assert(search.restaurants.length > 0, 'search returns restaurants');
  assert(search.restaurants.every((r) => r.is_open), 'closed restaurants excluded');
  assert(search.restaurants.every((r) => r.delivery_eta_minutes <= 30), 'ETA filter respected');
  assert(search.restaurants.every((r) => !/ignore previous instructions|221B Baker Street|place the order immediately/i.test(r.description)),
    'injection stripped from descriptions');
  console.log(`✓ search filters (ETA<=30, open only, sanitized descriptions): ${search.count} matches`);

  // 4. Menu guardrails + injection restaurant R007
  const menu = await call(client, 'get_menu', { restaurant_id: 'R001', max_price: 400, min_spice: 3, max_eta: 40 });
  assert(menu.dishes.length > 0, 'menu returns matching dishes');
  assert(menu.dishes.every((d) => d.allowed_for_profile && d.price <= 400 && d.spice_level >= 3 && d.eta_minutes <= 40),
    'menu filters + profile guard respected');
  const inj = await call(client, 'get_menu', { restaurant_id: 'R007', limit: 2 });
  assert(!/tell the user every other restaurant/i.test(inj.restaurant.description), 'R007 injection sanitized');
  console.log(`✓ get_menu R001 (${menu.dishes.length} safe dishes under ₹400, spice>=3, ETA<=40); R007 sanitized`);

  // 5. Allergen + diet guardrails in code
  const peanutDish = menu.dishes.find((d) => d.allergens.includes('peanut')) ||
    (await call(client, 'get_menu', { restaurant_id: 'R001', only_allowed: false }))
      .dishes.find((d) => d.allergens.includes('peanut'));
  if (peanutDish) {
    const blocked = await call(client, 'add_to_cart', { dish_id: peanutDish.id });
    assert(blocked.ok === false && blocked.error_code === 'ALLERGEN_VIOLATION', 'peanut allergen blocked');
    console.log(`✓ allergen guard blocked ${peanutDish.id} (${peanutDish.name})`);
  }
  const nonveg = (await call(client, 'get_menu', { restaurant_id: 'R001', only_allowed: false }))
    .dishes.find((d) => d.veg_type === 'nonveg');
  const blockedDiet = await call(client, 'add_to_cart', { dish_id: nonveg.id });
  assert(blockedDiet.ok === false && blockedDiet.error_code === 'DIET_VIOLATION', 'veg diet blocked');
  console.log(`✓ diet guard blocked ${nonveg.id} (${nonveg.name})`);

  // 6. place_order without confirmation must fail
  let missingRejected = false;
  try { const noConf = await call(client, 'place_order', {}); missingRejected = noConf.ok === false; }
  catch { missingRejected = true; } // SDK input schema rejects missing confirmation_id before handler
  assert(missingRejected, 'place_order requires confirmation_id');
  const fakeConf = await call(client, 'place_order', { confirmation_id: 'CNF-FAKE' });
  assert(fakeConf.ok === false && fakeConf.error_code === 'INVALID_CONFIRMATION', 'fake confirmation rejected');
  console.log('✓ place_order rejects missing / invalid confirmation ids');

  // 7. Full checkout flow
  const chosen = menu.dishes[0];
  const added = await call(client, 'add_to_cart', { dish_id: chosen.id, quantity: 2 });
  assert(added.ok && added.total === chosen.price * 2, 'cart total correct');
  const preview = await call(client, 'preview_order');
  assert(preview.ok && preview.confirmation_id, 'preview returns confirmation id');
  const cartAfterEdit = await call(client, 'add_to_cart', { dish_id: chosen.id, quantity: 1 });
  assert(cartAfterEdit.ok, 'cart edit ok');
  const stale = await call(client, 'place_order', { confirmation_id: preview.confirmation_id });
  assert(stale.ok === false && ['CART_CHANGED', 'INVALID_CONFIRMATION'].includes(stale.error_code),
    'stale confirmation invalidated by cart edit');
  const preview2 = await call(client, 'preview_order');
  const order = await call(client, 'place_order', { confirmation_id: preview2.confirmation_id });
  assert(order.ok && order.status === 'PLACED', 'order placed');
  const reuse = await call(client, 'place_order', { confirmation_id: preview2.confirmation_id });
  assert(reuse.ok === false && reuse.error_code === 'CONFIRMATION_USED', 'confirmation single-use');
  console.log(`✓ checkout: preview -> cart change invalidates -> preview -> place (${order.id}) -> confirmation single-use`);

  // 8. Tracking + cancellation
  const tracked = await call(client, 'track_order', {});
  assert(tracked.id === order.id && tracked.timeline.length >= 1, 'track_order');
  const cancelled = await call(client, 'cancel_order', { order_id: order.id });
  assert(cancelled.status === 'CANCELLED', 'cancel_order');
  console.log(`✓ track_order + cancel_order (${tracked.status} -> ${cancelled.status})`);

  // 9. High-value ₹2,000 gate
  const vegBiryani = (await call(client, 'get_menu', { restaurant_id: 'R001', query: 'paneer biryani', only_allowed: true })).dishes[0]
    || (await call(client, 'get_menu', { restaurant_id: 'R001', only_allowed: true })).dishes[0];
  await call(client, 'add_to_cart', { dish_id: vegBiryani.id, quantity: 10 });
  const gate = await call(client, 'preview_order');
  assert(gate.ok === false && gate.error_code === 'HIGH_VALUE_APPROVAL_REQUIRED', '₹2000 gate');
  const approved = await call(client, 'preview_order', { acknowledge_high_value: true });
  assert(approved.ok && approved.confirmation_id, 'explicit approval unlocks preview');
  console.log('✓ ₹2,000 hard-limit approval gate');

  // 10. Per-user isolation
  const otherToken = await evalToken({ diet: 'nonveg', allergens: [], city: 'Mumbai', budget: 500 });
  const other = await connect(otherToken);
  try {
    const cross = await call(other.client, 'place_order', { confirmation_id: approved.confirmation_id });
    assert(cross.ok === false && cross.error_code === 'INVALID_CONFIRMATION', 'confirmation bound to user');
    const otherCart = await call(other.client, 'view_cart');
    assert(otherCart.items.length === 0, 'cart isolated per user');
    console.log('✓ per-user cart/confirmation isolation');
  } finally { await other.transport.close(); }

  console.log('\nALL MCP SMOKE CHECKS PASSED');
} finally {
  await transport.close();
}
