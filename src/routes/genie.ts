import { Router } from 'express';
import type { AuthedRequest } from '../auth.js';
import { requireAuth, userFromToken } from '../auth.js';
import { listOrders, onOrderStatusChange } from '../commerce.js';
import { getGenieSession, getSuggestions, getUsualOrder, runGenieTurn, type Emit } from '../genie/agent.js';
import { initSseHeaders, publish, subscribe, type SseEvent } from '../genie/events.js';
import { ah } from './ah.js';

export const genieRouter = Router();

// Push order-status simulator transitions into the user's live chat stream (G3).
onOrderStatusChange((order) => {
  publish(order.user_id, { type: 'order_status', order });
});

genieRouter.get('/suggestions', requireAuth, ah(async (req: AuthedRequest, res) => {
  const s = await getSuggestions(req.user!);
  res.json({ ...s, usual: await getUsualOrder(req.user!.id) });
}));

/** Long-lived SSE for live order tracking pushed into chat. */
genieRouter.get('/stream', ah(async (req, res) => {
  const token = String(req.query.token ?? '');
  const user = await userFromToken(token);
  if (!user) { res.status(401).json({ error: 'UNAUTHORIZED' }); return; }
  initSseHeaders(res);
  const sessionId = req.query.session_id ? String(req.query.session_id) : undefined;
  res.write(`data: ${JSON.stringify({ type: 'connected', user_id: user.id })}\n\n`);
  const unsubscribe = subscribe(user.id, res, sessionId);
  let closed = false;
  let timer: NodeJS.Timeout | null = null;
  const tick = async () => {
    if (closed) return;
    try {
      // listOrders advances active orders and persists transitions; the status-change
      // listener above publishes them into this stream in real time.
      await listOrders(user, 5);
    } catch { /* ignore transient errors */ }
    if (!closed) timer = setTimeout(tick, 3000);
  };
  timer = setTimeout(tick, 3000);
  req.on('close', () => {
    closed = true;
    if (timer) clearTimeout(timer);
    unsubscribe();
  });
}));

/** Streaming chat with visible tool-call trace; consumes the same MCP tools. */
genieRouter.post('/chat', requireAuth, ah(async (req: AuthedRequest, res) => {
  const message = String(req.body?.message ?? '').trim();
  if (!message) { res.status(400).json({ error: 'EMPTY_MESSAGE' }); return; }
  const session = getGenieSession(req.user!, req.body?.session_id ? String(req.body.session_id) : undefined);
  if (req.body?.hinglish === true) session.hinglish = true;
  initSseHeaders(res);
  const emit: Emit = (event: SseEvent) => {
    try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { /* client disconnected */ }
  };
  emit({ type: 'start', session_id: session.sessionId, user_id: req.user!.id });
  try {
    await runGenieTurn(req.user!, session, message, emit);
  } catch (err) {
    console.error('[genie]', err);
    emit({ type: 'error', message: (err as Error).message });
  }
  res.end();
}));

/** Non-streaming JSON variant for programmatic callers. */
genieRouter.post('/message', requireAuth, ah(async (req: AuthedRequest, res) => {
  const message = String(req.body?.message ?? '').trim();
  if (!message) { res.status(400).json({ error: 'EMPTY_MESSAGE' }); return; }
  const session = getGenieSession(req.user!, req.body?.session_id ? String(req.body.session_id) : undefined);
  if (req.body?.hinglish === true) session.hinglish = true;
  const events: SseEvent[] = [];
  const result = await runGenieTurn(req.user!, session, message, (e) => events.push(e));
  res.json({ ...result, events });
}));
