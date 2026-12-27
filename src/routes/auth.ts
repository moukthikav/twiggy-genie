import { Router } from 'express';
import { z } from 'zod';
import { createSession, createUser, hashToken, requireAuth, updateProfile, userFromToken, verifyPassword, bearerToken, type AuthedRequest } from '../auth.js';
import { row, run } from '../db.js';
import { ah } from './ah.js';

export const authRouter = Router();

const signupSchema = z.object({
  name: z.string().min(1).optional(),
  email: z.string().email(),
  password: z.string().min(6),
  city: z.string().optional(),
  address: z.string().optional(),
  diet: z.enum(['veg', 'nonveg', 'jain', 'eggetarian']).optional(),
  allergens: z.array(z.string()).optional(),
  budget: z.number().positive().optional(),
});

authRouter.post('/signup', ah(async (req, res) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'INVALID_INPUT', details: parsed.error.flatten() });
    return;
  }
  const existing = await row<{ id: string }>('SELECT id FROM users WHERE email = ?', parsed.data.email);
  if (existing) {
    res.status(409).json({ error: 'EMAIL_EXISTS', message: 'An account with this email already exists.' });
    return;
  }
  const { user, token } = await createUser(parsed.data);
  res.status(201).json({ token, user });
}));

authRouter.post('/login', ah(async (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const password = String(req.body?.password ?? '');
  const u = await row<{ id: string; password_hash: string | null }>('SELECT id, password_hash FROM users WHERE LOWER(email) = ?', email);
  if (!u || !u.password_hash || !verifyPassword(password, u.password_hash)) {
    res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' });
    return;
  }
  const token = await createSession(u.id);
  const user = await userFromToken(token);
  res.json({ token, user });
}));

authRouter.get('/me', requireAuth, (req: AuthedRequest, res) => {
  res.json({ user: req.user });
});

authRouter.patch('/profile', requireAuth, ah(async (req: AuthedRequest, res) => {
  const patch = z.object({
    name: z.string().min(1).optional(),
    address: z.string().min(2).optional(),
    city: z.string().min(2).optional(),
    lat: z.number().optional(),
    lng: z.number().optional(),
    diet: z.enum(['veg', 'nonveg', 'jain', 'eggetarian']).optional(),
    allergens: z.array(z.string()).optional(),
    default_budget: z.number().positive().optional(),
    budget: z.number().positive().optional(),
    phone: z.string().optional(),
  }).safeParse(req.body);
  if (!patch.success) {
    res.status(400).json({ error: 'INVALID_INPUT', details: patch.error.flatten() });
    return;
  }
  res.json({ user: await updateProfile(req.user!.id, patch.data) });
}));

authRouter.post('/logout', ah(async (req, res) => {
  const token = bearerToken(req);
  if (token) await run('DELETE FROM sessions WHERE token_hash = ?', hashToken(token));
  res.json({ ok: true });
}));
