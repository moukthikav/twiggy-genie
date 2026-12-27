import crypto from 'node:crypto';
import { Router } from 'express';
import type { AuthedRequest } from '../auth.js';
import { requireAuth, toUser } from '../auth.js';
import { addToCart, getCart } from '../commerce.js';
import { row, run } from '../db.js';
import type { UserRow } from '../auth.js';
import { ah } from './ah.js';

export const groupsRouter = Router();

/** Create a shareable link for the current cart. */
groupsRouter.post('/create', requireAuth, ah(async (req: AuthedRequest, res) => {
  const code = crypto.randomBytes(4).toString('hex').toUpperCase();
  await run('INSERT INTO group_links (code, owner_user_id, created_at) VALUES (?, ?, ?)',
    code, req.user!.id, Date.now());
  res.status(201).json({
    code,
    link: `/join/${code}`,
    cart: await getCart(req.user!),
    note: 'Friends with this link can add items to the shared cart; the owner profile diet/allergen guardrails still apply.',
  });
}));

/** Inspect a shared cart (viewer authenticated as a friend or owner). */
groupsRouter.get('/:code', requireAuth, ah(async (req: AuthedRequest, res) => {
  const link = await row<{ code: string; owner_user_id: string }>(
    'SELECT * FROM group_links WHERE code = ?', req.params.code);
  if (!link) { res.status(404).json({ error: 'LINK_NOT_FOUND' }); return; }
  const owner = await row<UserRow>('SELECT * FROM users WHERE id = ?', link.owner_user_id);
  if (!owner) { res.status(404).json({ error: 'OWNER_NOT_FOUND' }); return; }
  res.json({
    code: link.code,
    owner: { name: owner.name, city: owner.city, diet: owner.diet, allergens: JSON.parse(owner.allergens) },
    is_owner: owner.id === req.user!.id,
    cart: await getCart(toUser(owner)),
  });
}));

/** A friend adds a dish to the shared cart; guardrails use the owner's profile. */
groupsRouter.post('/:code/add', requireAuth, ah(async (req: AuthedRequest, res) => {
  const link = await row<{ code: string; owner_user_id: string }>(
    'SELECT * FROM group_links WHERE code = ?', req.params.code);
  if (!link) { res.status(404).json({ error: 'LINK_NOT_FOUND' }); return; }
  const owner = await row<UserRow>('SELECT * FROM users WHERE id = ?', link.owner_user_id);
  if (!owner) { res.status(404).json({ error: 'OWNER_NOT_FOUND' }); return; }
  try {
    const cart = await addToCart(toUser(owner), {
      dish_id: req.body?.dish_id,
      quantity: req.body?.quantity ?? 1,
      set_quantity: req.body?.set_quantity,
    });
    res.json({ ok: true, added_by: req.user!.name, cart });
  } catch (err) {
    res.status(400).json({ ok: false, error: (err as Error).message });
  }
}));
