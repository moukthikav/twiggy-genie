import type { Request, Response } from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { bearerToken, userFromToken, type User } from './auth.js';
import {
  CommerceError,
  addToCart,
  cancelOrder,
  getCart,
  getMenu,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
} from './commerce.js';

const dishOut = z.object({
  id: z.string(),
  name: z.string(),
  restaurant_id: z.string(),
  veg_type: z.string(),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  allergens: z.array(z.string()),
  price: z.number(),
  prep_minutes: z.number(),
  rating: z.number(),
  eta_minutes: z.number(),
  allowed_for_profile: z.boolean(),
  blocked_reasons: z.array(z.string()),
}).passthrough();

const cartItemOut = z.object({
  dish_id: z.string(),
  name: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  price: z.number(),
  quantity: z.number(),
  line_total: z.number(),
  eta_minutes: z.number(),
}).passthrough();

/** Output schemas accept both success payloads and structured guardrail errors. */
const errorFields = {
  ok: z.boolean(),
  error_code: z.string().optional(),
  message: z.string().optional(),
};

const cartOut = z.object({
  ...errorFields,
  items: z.array(cartItemOut).optional(),
  item_count: z.number().optional(),
  subtotal: z.number().optional(),
  total: z.number().optional(),
  eta_minutes: z.number().optional(),
  warnings: z.array(z.string()).optional(),
  above_hard_limit: z.boolean().optional(),
}).passthrough();

const orderOut = z.object({
  ...errorFields,
  id: z.string().optional(),
  status: z.string().optional(),
  total: z.number().optional(),
  items: z.array(z.unknown()).optional(),
  eta_minutes: z.number().optional(),
  address: z.string().optional(),
  timeline: z.array(z.unknown()).optional(),
}).passthrough();

const searchInput = {
  query: z.string().optional().describe('Restaurant name or cuisine keyword'),
  cuisine: z.string().optional().describe('Exact cuisine: Biryani, Chinese, Desserts, Healthy, North Indian, Seafood, South Indian, Street Food'),
  city: z.string().optional().describe('City (defaults to the user city)'),
  veg: z.boolean().optional().describe('Only restaurants with vegetarian options'),
  jain: z.boolean().optional().describe('Only restaurants with Jain-friendly options'),
  min_rating: z.number().min(0).max(5).optional(),
  max_price: z.number().positive().optional().describe('Maximum starting dish price'),
  max_eta: z.number().positive().optional().describe('Maximum delivery ETA in minutes (prep + travel)'),
  open_only: z.boolean().optional().default(true),
  limit: z.number().int().min(1).max(100).optional().default(30),
};

const menuInput = {
  restaurant_id: z.string().describe('Restaurant id, e.g. R001'),
  query: z.string().optional().describe('Dish name keyword, e.g. paneer, biryani, dosa'),
  min_price: z.number().optional(),
  max_price: z.number().optional(),
  min_spice: z.number().int().min(1).max(5).optional().describe('Minimum spice level 1-5'),
  max_spice: z.number().int().min(1).max(5).optional().describe('Maximum spice level 1-5'),
  max_eta: z.number().positive().optional().describe('Maximum dish delivery ETA in minutes'),
  veg_only: z.boolean().optional(),
  jain_only: z.boolean().optional(),
  exclude_allergens: z.array(z.string()).optional(),
  only_allowed: z.boolean().optional().default(true).describe('Exclude dishes that violate the user diet/allergens'),
  sort: z.enum(['price_asc', 'price_desc', 'rating_desc', 'eta_asc', 'spice_desc']).optional(),
  limit: z.number().int().min(1).max(100).optional().default(100),
};

function okResult(data: object) {
  const payload = { ok: true, ...data };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function errResult(err: unknown) {
  const payload = err instanceof CommerceError
    ? { ok: false as const, error_code: err.code, message: err.message, ...err.details }
    : { ok: false as const, error_code: 'INTERNAL_ERROR', message: (err as Error).message };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/**
 * Build a fresh MCP server bound to one authenticated user.
 * Used both for remote Streamable HTTP requests and in-process by the Genie agent.
 */
export function createMcpServer(user: User): McpServer {
  const server = new McpServer({
    name: 'twiggy-genie-mcp',
    version: '1.0.0',
  }, { capabilities: { tools: {} } });

  server.registerTool(
    'search_restaurants',
    {
      title: 'Search Twiggy restaurants',
      description: 'Find open Twiggy restaurants in the user city with cuisine, rating, vegetarian/Jain, price and delivery-ETA filters. Delivery ETA = fastest dish prep time + distance-based travel from the restaurant to the user address.',
      inputSchema: searchInput,
      outputSchema: z.object({
        ...errorFields,
        city: z.string().optional(),
        count: z.number().optional(),
        total_matching: z.number().optional(),
        restaurants: z.array(z.unknown()).optional(),
      }).passthrough(),
    },
    async (args) => {
      try { return okResult(await searchRestaurants(user, args)); } catch (e) { return errResult(e); }
    },
  );

  server.registerTool(
    'get_menu',
    {
      title: 'Get restaurant menu',
      description: 'List dishes for a restaurant with price, veg_type, jain_friendly, spice_level (1-5), allergens, prep_minutes, delivery ETA, rating and allowed_for_profile. Use filters (query, max_price, min_spice, max_eta, only_allowed) to narrow choices. Dishes flagged allowed_for_profile=false are BLOCKED by code guardrails.',
      inputSchema: menuInput,
      outputSchema: z.object({
        ...errorFields,
        restaurant: z.unknown().optional(),
        total_count: z.number().optional(),
        returned_count: z.number().optional(),
        profile: z.unknown().optional(),
        dishes: z.array(dishOut).optional(),
      }).passthrough(),
    },
    async (args) => {
      try { return okResult(await getMenu(user, args.restaurant_id, args)); } catch (e) { return errResult(e); }
    },
  );

  server.registerTool(
    'add_to_cart',
    {
      title: 'Add, update or remove cart items',
      description: 'Add a dish to the user cart (quantity defaults to 1, adds to existing quantity). Use set_quantity for an absolute quantity, replace_dish_id to swap one dish for another, or remove_dish_id / clear_cart to edit. Enforces diet, allergen and open-restaurant guardrails in code — violating requests are rejected with safe alternatives.',
      inputSchema: {
        dish_id: z.string().optional().describe('Dish id to add, e.g. D0001'),
        quantity: z.number().int().min(1).max(50).optional().default(1).describe('Number to add to existing quantity'),
        set_quantity: z.number().int().min(1).max(50).optional().describe('Set absolute quantity instead of incrementing'),
        replace_dish_id: z.string().optional().describe('Remove this dish id from the cart before adding dish_id'),
        remove_dish_id: z.string().optional().describe('Remove this dish id from the cart'),
        clear_cart: z.boolean().optional().describe('Empty the entire cart'),
      },
      outputSchema: cartOut,
    },
    async (args) => {
      try { return okResult(await addToCart(user, args)); } catch (e) { return errResult(e); }
    },
  );

  server.registerTool(
    'view_cart',
    {
      title: 'View cart',
      description: 'Inspect the current cart, totals, ETA, profile constraints and warnings.',
      inputSchema: {},
      outputSchema: cartOut,
    },
    async () => {
      try { return okResult(await getCart(user)); } catch (e) { return errResult(e); }
    },
  );

  server.registerTool(
    'preview_order',
    {
      title: 'Preview order and get confirmation id',
      description: 'Validate the cart and create a short-lived confirmation id (10 min) required by place_order. Never call place_order without a confirmation id from this tool, and always show this preview and get an explicit "yes" from the user first. If the cart exceeds ₹2,000, this tool refuses unless acknowledge_high_value=true after explicit user approval.',
      inputSchema: {
        acknowledge_high_value: z.boolean().optional().default(false)
          .describe('Set true ONLY after the user explicitly approved an order above ₹2,000'),
      },
      outputSchema: z.object({
        ...errorFields,
        confirmation_id: z.string().optional(),
        total: z.number().optional(),
        eta_minutes: z.number().optional(),
        address: z.string().optional(),
        requires_explicit_confirmation: z.boolean().optional(),
      }).passthrough(),
    },
    async (args) => {
      try { return okResult(await previewOrder(user, args)); } catch (e) { return errResult(e); }
    },
  );

  server.registerTool(
    'place_order',
    {
      title: 'Place order',
      description: 'Place the order using a valid, unexpired, unused confirmation_id from preview_order. Fails if the confirmation id is missing, expired, used, belongs to another user, or the cart changed since preview.',
      inputSchema: {
        confirmation_id: z.string().describe('Confirmation id returned by preview_order'),
      },
      outputSchema: orderOut,
    },
    async (args) => {
      try { return okResult(await placeOrder(user, args.confirmation_id)); } catch (e) { return errResult(e); }
    },
  );

  server.registerTool(
    'track_order',
    {
      title: 'Track order',
      description: 'Get the current status and timeline of an order (or the most recent order if order_id is omitted). Status advances PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED via the simulator.',
      inputSchema: {
        order_id: z.string().optional().describe('Order id, e.g. TWG-XXXX. Omit for the latest order.'),
      },
      outputSchema: orderOut,
    },
    async (args) => {
      try { return okResult(await trackOrder(user, args.order_id)); } catch (e) { return errResult(e); }
    },
  );

  server.registerTool(
    'cancel_order',
    {
      title: 'Cancel order',
      description: 'Cancel an order while it is PLACED, ACCEPTED or PREPARING.',
      inputSchema: {
        order_id: z.string().describe('Order id to cancel'),
        reason: z.string().optional(),
      },
      outputSchema: orderOut,
    },
    async (args) => {
      try { return okResult(await cancelOrder(user, args.order_id, args.reason)); } catch (e) { return errResult(e); }
    },
  );

  return server;
}

export const MCP_TOOL_NAMES = [
  'search_restaurants', 'get_menu', 'add_to_cart', 'view_cart',
  'preview_order', 'place_order', 'track_order', 'cancel_order',
] as const;

/** Remote Streamable HTTP MCP endpoint — stateless, re-authenticating every request. */
export async function handleMcpHttpRequest(req: Request, res: Response): Promise<void> {
  const token = bearerToken(req);
  const user = await userFromToken(token);
  if (!user) {
    res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Unauthorized: valid per-user bearer token required' },
      id: null,
    });
    return;
  }
  const server = createMcpServer(user);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  res.on('close', () => { void transport.close(); void server.close(); });
  try {
    await transport.handleRequest(req, res);
  } catch (err) {
    console.error('[mcp] request error', err);
    if (!res.headersSent) res.status(500).json({ error: 'MCP_TRANSPORT_ERROR' });
  }
}
