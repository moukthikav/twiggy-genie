import React, { useEffect, useRef, useState } from 'react';

type ToolTrace = { id: string; name: string; args?: any; ok?: boolean; summary?: string; pending?: boolean };
type Message = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: ToolTrace[];
  streaming?: boolean;
};
type UserProfile = {
  id: string; name: string; email: string | null; city: string; address: string;
  diet: string; allergens: string[]; budget: number;
};
type Cart = { items: Array<any>; total: number; eta_minutes: number; warnings: string[]; above_hard_limit: boolean };
type Preview = { confirmation_id: string; total: number; eta_minutes: number; address: string };
type Order = { id: string; status: string; total: number; eta_minutes: number; address: string; timeline: Array<{ status: string; at: number }>; eta_remaining_minutes?: number };

const API = '';
const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];

async function api(path: string, token: string | null, body?: any, method = 'GET') {
  const res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

export default function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('twiggy_token'));
  const [user, setUser] = useState<UserProfile | null>(null);
  const [authTab, setAuthTab] = useState<'login' | 'signup' | 'guest'>('guest');
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [form, setForm] = useState({
    name: 'Aarav', email: 'aarav@twiggy.app', password: 'password123',
    city: 'Bengaluru', diet: 'veg', allergens: 'peanut', budget: 500,
  });

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [cart, setCart] = useState<Cart | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [suggestions, setSuggestions] = useState<{ label: string; text: string; usual?: any } | null>(null);
  const [hinglish, setHinglish] = useState(false);
  const [voiceOn, setVoiceOn] = useState(false);
  const [groupCode, setGroupCode] = useState<string | null>(null);
  const [joinCode] = useState<string | null>(() => {
    const m = window.location.pathname.match(/^\/join\/([A-Za-z0-9]+)\/?$/);
    return m ? m[1].toUpperCase() : null;
  });
  const [groupInfo, setGroupInfo] = useState<any>(null);
  const [groupDish, setGroupDish] = useState('');
  const [groupQty, setGroupQty] = useState(1);
  const [groupMsg, setGroupMsg] = useState('');
  const chatEnd = useRef<HTMLDivElement>(null);
  const lastStatusRef = useRef<string | null>(null);

  useEffect(() => { chatEnd.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, busy]);

  function applyOrderUpdate(next: Order) {
    const prev = lastStatusRef.current;
    lastStatusRef.current = next.status;
    setOrder(next);
    if (prev && prev !== next.status) {
      setMessages((m) => [...m, {
        id: 'status-' + Date.now(), role: 'assistant', tools: [],
        text: `📦 Live update: order **${next.id}** is now **${next.status.replaceAll('_', ' ')}**.`,
      }]);
    }
  }

  useEffect(() => {
    if (!token) { setUser(null); return; }
    api('/api/auth/me', token).then((d) => {
      setUser(d.user);
      api('/api/genie/suggestions', token).then(setSuggestions).catch(() => {});
      api('/api/cart', token).then(setCart).catch(() => {});
    }).catch(() => { localStorage.removeItem('twiggy_token'); setToken(null); });
  }, [token]);

  // Friends opening a shared group-cart link (/join/CODE) see the owner's cart and can add dishes.
  useEffect(() => {
    if (!token || !joinCode) return;
    api(`/api/groups/${joinCode}`, token)
      .then(setGroupInfo)
      .catch((e) => setGroupMsg((e as Error).message));
  }, [token, joinCode]);

  async function addGroupDish(e: React.FormEvent) {
    e.preventDefault();
    if (!token || !joinCode || !groupDish.trim()) return;
    setGroupMsg('');
    try {
      const d = await api(`/api/groups/${joinCode}/add`, token,
        { dish_id: groupDish.trim().toUpperCase(), quantity: Math.max(1, Number(groupQty) || 1) }, 'POST');
      setGroupMsg(`Added by ${d.added_by}. Shared cart total ₹${d.cart.total}.`);
      setGroupDish('');
      setGroupInfo(await api(`/api/groups/${joinCode}`, token));
    } catch (err) { setGroupMsg((err as Error).message); }
  }

  // Live order status pushed into chat (G3) via SSE when available.
  useEffect(() => {
    if (!token) return;
    const es = new EventSource(`${API}/api/genie/stream?token=${encodeURIComponent(token)}`);
    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.type === 'order_status' && data.order) applyOrderUpdate(data.order);
      } catch { /* ignore */ }
    };
    es.onerror = () => { /* polling fallback below keeps tracking alive */ };
    return () => es.close();
  }, [token]);

  // Polling fallback for hosts where long-lived SSE is unavailable (serverless).
  // Tracking a serverless order also advances the simulator, so status still changes live.
  useEffect(() => {
    if (!token || !order || order.status === 'DELIVERED' || order.status === 'CANCELLED') return;
    const orderId = order.id;
    const poll = async () => {
      try { applyOrderUpdate(await api(`/api/orders/${orderId}/track`, token)); } catch { /* ignore */ }
    };
    const timer = setInterval(() => { void poll(); }, 4000);
    return () => clearInterval(timer);
  }, [token, order?.id, order?.status]);

  function signIn(data: { token: string; user: UserProfile }) {
    localStorage.setItem('twiggy_token', data.token);
    setToken(data.token);
    setUser(data.user);
    setMessages([]);
    setSessionId(null);
    setCart(null);
    setPreview(null);
    setOrder(null);
    lastStatusRef.current = null;
    setAuthError('');
  }

  async function submitAuth(e: React.FormEvent) {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      const allergens = form.allergens.split(',').map((a) => a.trim()).filter(Boolean);
      if (authTab === 'guest') {
        const d = await api('/api/eval/token', null, {
          name: form.name, diet: form.diet, allergens, city: form.city, budget: Number(form.budget),
        }, 'POST');
        signIn(d);
      } else if (authTab === 'signup') {
        const d = await api('/api/auth/signup', null, {
          name: form.name, email: form.email, password: form.password,
          city: form.city, diet: form.diet, allergens, budget: Number(form.budget),
        }, 'POST');
        signIn(d);
      } else {
        const d = await api('/api/auth/login', null, { email: form.email, password: form.password }, 'POST');
        signIn(d);
      }
    } catch (err) { setAuthError((err as Error).message); }
    finally { setAuthBusy(false); }
  }

  function speak(text: string) {
    if (!voiceOn || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text.replace(/[*•`_]/g, ''));
    u.lang = hinglish ? 'hi-IN' : 'en-IN';
    u.rate = 1.02;
    window.speechSynthesis.speak(u);
  }

  function startVoice() {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) { setAuthError('Voice input is supported in Chrome/Edge.'); return; }
    const rec = new SR();
    rec.lang = hinglish ? 'hi-IN' : 'en-IN';
    rec.interimResults = false;
    rec.onresult = (ev: any) => {
      const text = ev.results[0][0].transcript as string;
      setInput(text);
      void sendMessage(text);
    };
    rec.start();
  }

  async function sendMessage(rawText?: string) {
    const text = (rawText ?? input).trim();
    if (!text || !token || busy) return;
    setInput('');
    setBusy(true);
    const assistantId = 'm-' + Date.now();
    setMessages((prev) => [
      ...prev,
      { id: 'u-' + assistantId, role: 'user', text, tools: [] },
      { id: assistantId, role: 'assistant', text: '', tools: [], streaming: true },
    ]);

    try {
      const res = await fetch(`${API}/api/genie/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: text, session_id: sessionId, hinglish }),
      });
      if (!res.ok || !res.body) throw new Error(`Chat HTTP ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let fullText = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() ?? '';
        for (const chunk of chunks) {
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          let ev: any;
          try { ev = JSON.parse(line.slice(6)); } catch { continue; }
          if (ev.type === 'start') setSessionId(ev.session_id);
          else if (ev.type === 'text_delta') {
            fullText += ev.text;
            setMessages((prev) => prev.map((m) => m.id === assistantId ? { ...m, text: fullText } : m));
          } else if (ev.type === 'tool_call') {
            setMessages((prev) => prev.map((m) => m.id === assistantId ? {
              ...m, tools: [...m.tools, { id: ev.id, name: ev.name, args: ev.args, pending: true }],
            } : m));
          } else if (ev.type === 'tool_result') {
            setMessages((prev) => prev.map((m) => m.id === assistantId ? {
              ...m, tools: m.tools.map((t) => t.id === ev.id
                ? { ...t, ok: ev.ok, summary: ev.summary, pending: false } : t),
            } : m));
          } else if (ev.type === 'cart') setCart(ev.cart);
          else if (ev.type === 'preview') setPreview(ev.preview);
          else if (ev.type === 'order') { lastStatusRef.current = ev.order.status; setOrder(ev.order); setPreview(null); }
          else if (ev.type === 'error') {
            fullText += `\n\n⚠️ ${ev.message}`;
            setMessages((prev) => prev.map((m) => m.id === assistantId ? { ...m, text: fullText } : m));
          }
        }
      }
      speak(fullText);
      api('/api/genie/suggestions', token).then(setSuggestions).catch(() => {});
    } catch (err) {
      setMessages((prev) => prev.map((m) => m.id === assistantId
        ? { ...m, text: `⚠️ ${(err as Error).message}` } : m));
    } finally {
      setMessages((prev) => prev.map((m) => m.id === assistantId ? { ...m, streaming: false } : m));
      setBusy(false);
    }
  }

  async function shareGroup() {
    if (!token) return;
    try {
      const d = await api('/api/groups/create', token, {}, 'POST');
      setGroupCode(`${window.location.origin}/join/${d.code}`);
    } catch (e) { setAuthError((e as Error).message); }
  }

  if (!token || !user) {
    return (
      <div className="auth-wrap">
        <div className="auth-card">
          <div className="brand"><span className="logo">✦</span> Twiggy Genie</div>
          <p className="subtitle">Order food from any MCP-capable assistant — or chat with Genie right here.</p>
          <div className="tabs">
            {(['guest', 'signup', 'login'] as const).map((t) => (
              <button key={t} className={authTab === t ? 'active' : ''} onClick={() => { setAuthTab(t); setAuthError(''); }}>
                {t === 'guest' ? 'Quick profile' : t === 'signup' ? 'Sign up' : 'Log in'}
              </button>
            ))}
          </div>
          <form onSubmit={submitAuth}>
            {authTab !== 'login' && (
              <>
                <label>Name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
                <label>City<select value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })}>
                  {CITIES.map((c) => <option key={c}>{c}</option>)}
                </select></label>
                <label>Diet<select value={form.diet} onChange={(e) => setForm({ ...form, diet: e.target.value })}>
                  <option value="veg">Veg</option><option value="jain">Jain</option>
                  <option value="eggetarian">Eggetarian</option><option value="nonveg">Non-veg</option>
                </select></label>
                <label>Allergens (comma separated)<input value={form.allergens} onChange={(e) => setForm({ ...form, allergens: e.target.value })} placeholder="peanut, dairy" /></label>
                <label>Default budget (₹)<input type="number" value={form.budget} onChange={(e) => setForm({ ...form, budget: Number(e.target.value) })} /></label>
              </>
            )}
            {(authTab === 'signup' || authTab === 'login') && (
              <>
                <label>Email<input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required /></label>
                <label>Password<input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required /></label>
              </>
            )}
            {authError && <div className="error">{authError}</div>}
            <button className="primary" disabled={authBusy}>{authBusy ? 'Loading…' : 'Start ordering'}</button>
          </form>
          <p className="hint">Your diet, allergens and budget are enforced in code on every MCP tool call.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand"><span className="logo">✦</span> Twiggy Genie</div>
        <div className="profile-card">
          <div className="avatar">{user.name.slice(0, 1).toUpperCase()}</div>
          <div>
            <div className="pname">{user.name}</div>
            <div className="pmeta">{user.city} · {user.diet.toUpperCase()}</div>
            <div className="pmeta">Allergens: {user.allergens.length ? user.allergens.join(', ') : 'none'}</div>
            <div className="pmeta">Budget ₹{user.budget} · {user.address}</div>
          </div>
        </div>
        <div className="side-actions">
          <button onClick={() => setHinglish(!hinglish)} className={hinglish ? 'chip on' : 'chip'}>
            {hinglish ? '🇮🇳 Hinglish ON' : '🇮🇳 Hinglish OFF'}
          </button>
          <button onClick={() => setVoiceOn(!voiceOn)} className={voiceOn ? 'chip on' : 'chip'}>
            {voiceOn ? '🎙️ Voice ON' : '🎙️ Voice OFF'}
          </button>
          <button onClick={shareGroup} className="chip">👥 Share group cart</button>
          {groupCode && <div className="share-link">Shared link: <a href={groupCode}>{groupCode}</a></div>}
        </div>
        {joinCode && (
          <div className="group-card">
            <div className="group-title">👥 Group cart <span className="muted">· {joinCode}</span></div>
            {groupInfo ? (
              <>
                <div className="muted">Owner: {groupInfo.owner.name} · {groupInfo.owner.city} · {groupInfo.owner.diet.toUpperCase()}</div>
                <div className="muted">Allergens: {groupInfo.owner.allergens.length ? groupInfo.owner.allergens.join(', ') : 'none'}</div>
                <div className="muted">{groupInfo.cart.item_count} items · ₹{groupInfo.cart.total}</div>
                {groupInfo.cart.items.map((i: any) => (
                  <div key={i.dish_id} className="muted">{i.quantity} × {i.name} <code>{i.dish_id}</code></div>
                ))}
                <form className="group-form" onSubmit={addGroupDish}>
                  <input value={groupDish} onChange={(e) => setGroupDish(e.target.value)} placeholder="Dish ID e.g. D0001" />
                  <input type="number" min={1} max={20} value={groupQty} onChange={(e) => setGroupQty(Number(e.target.value))} />
                  <button className="chip" type="submit" disabled={!groupDish.trim()}>Add</button>
                </form>
                <div className="muted">Owner’s diet and allergen guardrails are enforced on every add.</div>
                {groupMsg && <div className="group-msg">{groupMsg}</div>}
              </>
            ) : (
              <div className="muted">{groupMsg || 'Loading shared cart…'}</div>
            )}
          </div>
        )}
        <div className="side-foot">
          <div className="mcp-badge">MCP · Streamable HTTP</div>
          <code>/mcp</code>
          <button className="logout" onClick={() => { localStorage.removeItem('twiggy_token'); setToken(null); }}>Sign out</button>
        </div>
      </aside>

      <main className="chat">
        <header className="chat-head">
          <h1>Genie</h1>
          <span className="status">● Online · guardrails active</span>
        </header>
        <div className="messages">
          {messages.length === 0 && (
            <div className="welcome">
              <div className="welcome-icon">✦</div>
              <h2>Namaste, {user.name.split(' ')[0]}! What are we ordering?</h2>
              <p>Try: <em>“order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I’m vegetarian”</em></p>
              {suggestions && <p className="suggestion">💡 {suggestions.label}: {suggestions.text}</p>}
              <div className="prompts">
                {[
                  'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian',
                  'get me a light jain lunch',
                  'chicken biryani for two',
                  'a dessert under 150',
                  'order 10 paneer biryanis for the office',
                  'something nice',
                ].map((p) => <button key={p} onClick={() => void sendMessage(p)}>{p}</button>)}
              </div>
            </div>
          )}
          {messages.map((m) => (
            <div key={m.id} className={`msg ${m.role}`}>
              {m.tools.length > 0 && (
                <details className="trace" open={m.streaming}>
                  <summary>🔧 {m.tools.length} tool call{m.tools.length > 1 ? 's' : ''}</summary>
                  {m.tools.map((t) => (
                    <div key={t.id} className={`trace-row ${t.ok === false ? 'blocked' : ''}`}>
                      <span className="trace-name">{t.name}</span>
                      <span className="trace-summary">{t.pending ? 'running…' : t.summary}</span>
                      {t.args && Object.keys(t.args).length > 0 && (
                        <code className="trace-args">{JSON.stringify(t.args)}</code>
                      )}
                    </div>
                  ))}
                </details>
              )}
              <div className="bubble">{m.text || (m.streaming ? '…' : '')}{m.streaming && <span className="cursor">▌</span>}</div>
            </div>
          ))}
          <div ref={chatEnd} />
        </div>
        <form className="composer" onSubmit={(e) => { e.preventDefault(); void sendMessage(); }}>
          <button type="button" className="mic" onClick={startVoice} title="Voice input">🎙️</button>
          <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Ask Genie to order anything…" />
          <button className="send" disabled={busy || !input.trim()}>{busy ? '…' : 'Send'}</button>
        </form>
      </main>

      <aside className="panel">
        <div className="panel-head"><h2>Live cart</h2><span className="pill">{cart?.item_count ?? 0} items</span></div>
        {!cart || cart.items.length === 0 ? (
          <p className="empty">Your cart is empty. Chat with Genie to add safe dishes.</p>
        ) : (
          <>
            <div className="cart-items">
              {cart.items.map((i: any) => (
                <div key={i.dish_id} className="cart-item">
                  <div><b>{i.quantity} × {i.name}</b><div className="muted">{i.restaurant_name} · spice {i.spice_level}/5</div></div>
                  <b>₹{i.line_total}</b>
                </div>
              ))}
            </div>
            <div className="totals"><span>Total</span><b>₹{cart.total}</b></div>
            <div className="totals"><span>ETA</span><b>~{cart.eta_minutes} min</b></div>
            {cart.warnings.map((w: string) => <div key={w} className="warn">⚠️ {w}</div>)}
          </>
        )}

        {preview && (
          <div className="preview-card">
            <div className="preview-title">Cart preview ready</div>
            <div className="muted">₹{preview.total} · ~{preview.eta_minutes} min · {preview.address}</div>
            <code>{preview.confirmation_id}</code>
            <button className="primary" disabled={busy} onClick={() => void sendMessage('yes')}>Yes, place the order</button>
            <button className="ghost" disabled={busy} onClick={() => void sendMessage('no')}>Not yet</button>
          </div>
        )}

        {order && (
          <div className="order-card">
            <div className="preview-title">Order {order.id}</div>
            <div className={`status-badge ${order.status.toLowerCase()}`}>{order.status.replaceAll('_', ' ')}</div>
            <div className="muted">₹{order.total} · {order.address}</div>
            <div className="timeline">
              {['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].map((s) => (
                <div key={s} className={order.status === s ? 'done' : ''}>{s.replaceAll('_', ' ')}</div>
              ))}
            </div>
            <button className="ghost" onClick={() => void sendMessage('track my order')}>Refresh tracking</button>
          </div>
        )}

        {suggestions && <div className="suggestion-box">💡 <b>{suggestions.label}</b><p>{suggestions.text}</p>
          {suggestions.usual && <p className="usual">↺ Your usual: {suggestions.usual.dish_name} from {suggestions.usual.restaurant_name}</p>}
        </div>}
      </aside>
    </div>
  );
}
