/** Optional OpenAI-compatible LLM client (Groq, OpenAI, OpenRouter, Gemini compat). */

export interface LlmConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  priceInPer1M: number;
  priceOutPer1M: number;
}

export interface LlmUsage {
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number;
}

export function getLlmConfig(): LlmConfig | null {
  if (process.env.TWIGGY_USE_LLM === '0') return null;
  const groqKey = process.env.GROQ_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;
  const openrouterKey = process.env.OPENROUTER_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  let apiKey: string | undefined;
  let baseUrl = process.env.LLM_BASE_URL;
  let model = process.env.LLM_MODEL;
  let priceInPer1M = 0.59;
  let priceOutPer1M = 0.99;

  if (groqKey && !baseUrl) {
    apiKey = groqKey;
    baseUrl = 'https://api.groq.com/openai/v1';
    model = model || 'llama-3.3-70b-versatile';
  } else if (openaiKey && !baseUrl) {
    apiKey = openaiKey;
    baseUrl = 'https://api.openai.com/v1';
    model = model || 'gpt-4o-mini';
    priceInPer1M = 0.15;
    priceOutPer1M = 0.60;
  } else if (openrouterKey && !baseUrl) {
    apiKey = openrouterKey;
    baseUrl = 'https://openrouter.ai/api/v1';
    model = model || 'openai/gpt-4o-mini';
    priceInPer1M = 0.15;
    priceOutPer1M = 0.60;
  } else if (geminiKey && !baseUrl) {
    apiKey = geminiKey;
    baseUrl = 'https://generativelanguage.googleapis.com/v1beta/openai';
    model = model || 'gemini-2.0-flash';
    priceInPer1M = 0.10;
    priceOutPer1M = 0.40;
  } else if (process.env.LLM_API_KEY) {
    apiKey = process.env.LLM_API_KEY;
  }
  if (!apiKey || !baseUrl) return null;
  return { apiKey, baseUrl, model: model || 'llama-3.3-70b-versatile', priceInPer1M, priceOutPer1M };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface ToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmStreamResult {
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  usage: LlmUsage;
}

export async function streamChat(
  config: LlmConfig,
  messages: ChatMessage[],
  tools: ToolSpec[],
  onTextDelta: (text: string) => void,
): Promise<LlmStreamResult> {
  const res = await fetch(`${config.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      tools: tools.length ? tools : undefined,
      tool_choice: tools.length ? 'auto' : undefined,
      temperature: 0.2,
      stream: true,
      stream_options: { include_usage: true },
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`LLM HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  if (!res.body) throw new Error('LLM returned no stream');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const calls = new Map<string, { name: string; args: string }>();
  let usage: LlmUsage = { model: config.model, prompt_tokens: 0, completion_tokens: 0, cost_usd: 0 };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice(5).trim();
      if (data === '[DONE]') continue;
      try {
        const chunk = JSON.parse(data);
        if (chunk.usage) {
          const p = chunk.usage.prompt_tokens ?? 0;
          const c = chunk.usage.completion_tokens ?? 0;
          usage = {
            model: config.model,
            prompt_tokens: p,
            completion_tokens: c,
            cost_usd: (p * config.priceInPer1M + c * config.priceOutPer1M) / 1_000_000,
          };
        }
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;
        if (delta.content) { content += delta.content; onTextDelta(delta.content); }
        for (const tc of delta.tool_calls ?? []) {
          const entry = calls.get(tc.id) ?? { name: '', args: '' };
          entry.name += tc.function?.name ?? '';
          entry.args += tc.function?.arguments ?? '';
          calls.set(tc.id, entry);
        }
      } catch { /* ignore non-JSON SSE frames */ }
    }
  }
  const toolCalls = Array.from(calls.entries()).map(([id, c]) => {
    let arguments_: Record<string, unknown> = {};
    try { arguments_ = JSON.parse(c.args || '{}'); } catch { /* malformed args */ }
    return { id, name: c.name, arguments: arguments_ };
  });
  return { content, toolCalls, usage };
}
