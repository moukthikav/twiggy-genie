import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { IS_REMOTE_DB, ROOT_DIR, rows } from './db.js';
import { seedDatabase } from './seed.js';
import { handleMcpHttpRequest } from './mcp.js';
import { authRouter } from './routes/auth.js';
import { commerceRouter } from './routes/commerce.js';
import { evalRouter } from './routes/eval.js';
import { genieRouter } from './routes/genie.js';
import { groupsRouter } from './routes/groups.js';
import { advanceOrderStatus } from './commerce.js';

// Schema + seed complete before the app starts handling requests (top-level await works
// for both the local server and the Vercel Function cold start).
await seedDatabase();

export const app = express();
app.disable('x-powered-by');

// Mount MCP BEFORE express.json(): the SDK transport reads the raw Node request stream itself.
app.all('/mcp', (req, res, next) => {
  if (req.method === 'POST') { void handleMcpHttpRequest(req, res); return; }
  next();
});
app.get('/mcp', (_req, res) => {
  res.setHeader('Allow', 'POST');
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Streamable HTTP stateless mode: use POST /mcp' },
    id: null,
  });
});
app.delete('/mcp', (_req, res) => {
  res.setHeader('Allow', 'POST');
  res.status(405).end();
});

app.use(express.json({ limit: '2mb' }));

app.get('/api/health', async (_req, res, next) => {
  try {
    const stats = (await rows<{ r: number; d: number; u: number; o: number }>(
      `SELECT (SELECT COUNT(*) FROM restaurants) AS r,
              (SELECT COUNT(*) FROM dishes) AS d,
              (SELECT COUNT(*) FROM users) AS u,
              (SELECT COUNT(*) FROM orders) AS o`,
    ))[0];
    res.json({
      ok: true,
      service: 'twiggy-genie',
      db: IS_REMOTE_DB ? 'remote-libsql' : 'local-sqlite',
      ui: Boolean(staticDir),
      stats: { restaurants: stats.r, dishes: stats.d, users: stats.u, orders: stats.o },
    });
  } catch (err) { next(err); }
});

app.use('/api/auth', authRouter);
app.use('/api/eval', evalRouter);
// Mount these before the catch-all commerce router (which applies bearer auth to everything under /api).
app.use('/api/genie', genieRouter);
app.use('/api/groups', groupsRouter);
app.use('/api', commerceRouter);

// Serve the built Genie web app (Vite output public/). Locally it lives on disk; on Vercel
// the build output is bundled into the Function (vercel.json functions["src/server.ts"].includeFiles)
// so the same code serves the UI from the Function when the CDN has no static file for the path.
const staticCandidates = [
  path.join(ROOT_DIR, 'public'),
  path.join(process.cwd(), 'public'),
  path.join(ROOT_DIR, 'web', 'dist'),
];
const staticDir = staticCandidates.find((dir) => fs.existsSync(path.join(dir, 'index.html'))) ?? null;
if (staticDir) {
  app.use(express.static(staticDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/mcp')) { next(); return; }
    res.sendFile(path.join(staticDir, 'index.html'));
  });
} else {
  console.warn('[server] No built web UI (public/index.html) found; serving API + MCP only.');
}

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[server]', err);
  if (res.headersSent) { res.end(); return; }
  res.status(500).json({ error: 'INTERNAL_ERROR', message: err.message });
});

const onVercel = Boolean(process.env.VERCEL);
const port = Number(process.env.PORT ?? 3000);
if (process.env.TWIGGY_NO_LISTEN !== '1' && !onVercel) {
  app.listen(port, () => {
    console.log(`Twiggy Genie listening on http://localhost:${port}`);
    console.log(`MCP endpoint: http://localhost:${port}/mcp`);
    console.log(`Genie web app: http://localhost:${port}/`);
  });
  // Keep the order-status simulator ticking for live chat updates. On serverless there is
  // no reliable background timer, so status advances lazily on every read instead.
  setInterval(async () => {
    try {
      const active = await rows<{ id: string }>("SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')");
      for (const o of active) await advanceOrderStatus(o.id);
    } catch { /* db busy */ }
  }, 4000);
}

export default app;
