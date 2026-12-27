import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, initSchema, rows } from './db.js';
import { seedDatabase } from './seed.js';
import { handleMcpHttpRequest } from './mcp.js';
import { authRouter } from './routes/auth.js';
import { commerceRouter } from './routes/commerce.js';
import { evalRouter } from './routes/eval.js';
import { genieRouter } from './routes/genie.js';
import { groupsRouter } from './routes/groups.js';
import { advanceOrderStatus } from './commerce.js';

initSchema();
seedDatabase();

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

app.get('/api/health', (_req, res) => {
  const stats = {
    restaurants: rows<{ c: number }>('SELECT COUNT(*) AS c FROM restaurants')[0].c,
    dishes: rows<{ c: number }>('SELECT COUNT(*) AS c FROM dishes')[0].c,
    users: rows<{ c: number }>('SELECT COUNT(*) AS c FROM users')[0].c,
    orders: rows<{ c: number }>('SELECT COUNT(*) AS c FROM orders')[0].c,
  };
  res.json({ ok: true, service: 'twiggy-genie', stats });
});

app.use('/api/auth', authRouter);
app.use('/api/eval', evalRouter);
// Mount these before the catch-all commerce router (which applies bearer auth to everything under /api).
app.use('/api/genie', genieRouter);
app.use('/api/groups', groupsRouter);
app.use('/api', commerceRouter);

// Serve built Genie web app
const webDist = path.join(ROOT_DIR, 'web', 'dist');
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/mcp')) { next(); return; }
    res.sendFile(path.join(webDist, 'index.html'));
  });
}

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[server]', err);
  res.status(500).json({ error: 'INTERNAL_ERROR', message: err.message });
});

const port = Number(process.env.PORT ?? 3000);
if (process.env.TWIGGY_NO_LISTEN !== '1') {
  app.listen(port, () => {
    console.log(`Twiggy Genie listening on http://localhost:${port}`);
    console.log(`MCP endpoint: http://localhost:${port}/mcp`);
    console.log(`Genie web app: http://localhost:${port}/`);
  });
  // Keep the order-status simulator ticking for live chat updates.
  setInterval(() => {
    try {
      const active = rows<{ id: string }>("SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')");
      for (const o of active) advanceOrderStatus(o.id);
    } catch { /* db busy */ }
  }, 4000);
}
