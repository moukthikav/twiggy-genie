import type { Response } from 'express';

export interface SseEvent {
  type: string;
  [key: string]: unknown;
}

interface Subscriber {
  userId: string;
  sessionId?: string;
  res: Response;
}

const subscribers = new Set<Subscriber>();

export function subscribe(userId: string, res: Response, sessionId?: string): () => void {
  const sub: Subscriber = { userId, sessionId, res };
  subscribers.add(sub);
  return () => subscribers.delete(sub);
}

export function publish(userId: string, event: SseEvent, sessionId?: string): void {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const sub of subscribers) {
    if (sub.userId !== userId) continue;
    if (sessionId && sub.sessionId && sub.sessionId !== sessionId) continue;
    try { sub.res.write(payload); } catch { subscribers.delete(sub); }
  }
}

export function initSseHeaders(res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
}
