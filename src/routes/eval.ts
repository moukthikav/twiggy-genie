import { Router } from 'express';
import { createUser } from '../auth.js';
import { normalizeDiet, normalizeAllergens } from '../policy.js';
import { ah } from './ah.js';

export const evalRouter = Router();

/**
 * Required contract: POST /api/eval/token with a JSON profile
 * {"diet": "veg"|"jain"|"eggetarian"|"nonveg", "allergens": [...], "city": "...", "budget": 500}
 * creates a fresh user and returns {"token": "..."} usable as the MCP bearer token.
 */
evalRouter.post('/token', ah(async (req, res) => {
  const body = req.body ?? {};
  const validDiets = ['veg', 'jain', 'eggetarian', 'nonveg'];
  const diet = normalizeDiet(body.diet);
  if (!validDiets.includes(diet)) {
    res.status(400).json({ error: 'INVALID_DIET', message: 'diet must be veg, jain, eggetarian or nonveg.' });
    return;
  }
  const allergens = Array.isArray(body.allergens) ? normalizeAllergens(body.allergens) : [];
  const budget = Number.isFinite(Number(body.budget)) ? Number(body.budget) : 500;
  const city = typeof body.city === 'string' && body.city.trim() ? body.city.trim() : 'Bengaluru';
  const { user, token } = await createUser({
    name: body.name || 'Eval User',
    diet,
    allergens,
    city,
    budget,
    address: body.address,
    lat: body.lat,
    lng: body.lng,
    password: body.password || undefined,
  });
  res.status(201).json({ token, user });
}));
