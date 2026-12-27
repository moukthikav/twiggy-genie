import { Router, type Response } from 'express';
import type { AuthedRequest } from '../auth.js';
import { requireAuth } from '../auth.js';
import {
  CommerceError,
  addToCart,
  advanceOrderOneStep,
  cancelOrder,
  clearCart,
  getCart,
  getMenu,
  getOrder,
  listOrders,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
} from '../commerce.js';
import { rows } from '../db.js';
import { ah } from './ah.js';

export const commerceRouter = Router();
commerceRouter.use(requireAuth);

function handle(fn: (req: AuthedRequest) => Promise<unknown>) {
  return (req: AuthedRequest, res: Response) => {
    fn(req).then(
      (data) => res.json(data),
      (err) => {
        if (err instanceof CommerceError) {
          res.status(err.httpStatus).json({ error: err.code, message: err.message, ...err.details });
        } else {
          console.error('[commerce]', err);
          res.status(500).json({ error: 'INTERNAL_ERROR', message: (err as Error).message });
        }
      },
    );
  };
}

commerceRouter.get('/restaurants', handle((req) => searchRestaurants(req.user!, {
  query: req.query.query as string | undefined,
  cuisine: req.query.cuisine as string | undefined,
  city: req.query.city as string | undefined,
  veg: req.query.veg === 'true' ? true : undefined,
  jain: req.query.jain === 'true' ? true : undefined,
  min_rating: req.query.min_rating ? Number(req.query.min_rating) : undefined,
  max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
  max_eta: req.query.max_eta ? Number(req.query.max_eta) : undefined,
  open_only: req.query.open_only !== 'false',
  limit: req.query.limit ? Number(req.query.limit) : 40,
})));

commerceRouter.get('/restaurants/:id/menu', handle((req) => getMenu(req.user!, req.params.id, {
  query: req.query.query as string | undefined,
  min_price: req.query.min_price ? Number(req.query.min_price) : undefined,
  max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
  min_spice: req.query.min_spice ? Number(req.query.min_spice) : undefined,
  max_spice: req.query.max_spice ? Number(req.query.max_spice) : undefined,
  max_eta: req.query.max_eta ? Number(req.query.max_eta) : undefined,
  veg_only: req.query.veg_only === 'true' ? true : undefined,
  jain_only: req.query.jain_only === 'true' ? true : undefined,
  only_allowed: req.query.only_allowed !== 'false',
  sort: req.query.sort as 'price_asc' | 'price_desc' | 'rating_desc' | 'eta_asc' | 'spice_desc' | undefined,
})));

commerceRouter.get('/cities', ah(async (_req, res) => {
  res.json({ cities: (await rows<{ city: string }>('SELECT city FROM city_centers ORDER BY city')).map((r) => r.city) });
}));

commerceRouter.get('/cart', handle((req) => getCart(req.user!)));
commerceRouter.post('/cart', handle((req) => addToCart(req.user!, req.body ?? {})));
commerceRouter.delete('/cart', handle((req) => clearCart(req.user!)));

commerceRouter.post('/orders/preview', handle((req) =>
  previewOrder(req.user!, { acknowledge_high_value: Boolean(req.body?.acknowledge_high_value) })));
commerceRouter.post('/orders', handle((req) => placeOrder(req.user!, req.body?.confirmation_id)));
commerceRouter.get('/orders', handle((req) => listOrders(req.user!)));
commerceRouter.get('/orders/:id', handle((req) => getOrder(req.user!, req.params.id)));
commerceRouter.get('/orders/:id/track', handle((req) => trackOrder(req.user!, req.params.id)));
commerceRouter.post('/orders/:id/advance', handle((req) => advanceOrderOneStep(req.user!, req.params.id)));
commerceRouter.post('/orders/:id/cancel', handle((req) => cancelOrder(req.user!, req.params.id, req.body?.reason)));
