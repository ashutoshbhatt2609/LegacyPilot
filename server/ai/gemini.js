// Gemini provider: the same interface as the Claude provider (run / status /
// available) on the Gemini API's streamGenerateContent, with a manual
// function-calling loop. The model's parts are kept exactly as received so
// thought signatures go back unchanged, which Gemini 3 and 4 require.
import { AIError } from './provider.js';

const BLOCKED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'LANGUAGE']);
// keywords Gemini's OpenAPI-style `parameters` schema accepts
const SCHEMA_KEYS = new Set(['type', 'description', 'properties', 'required', 'items', 'enum', 'nullable', 'format', 'minItems', 'maxItems']);

/** Reduce a JSON Schema to the subset function declarations accept. */
export function toGeminiSchema(schema) {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (!SCHEMA_KEYS.has(k)) continue;
    if (k === 'properties') out.properties = Object.fromEntries(Object.entries(v).map(([n, s]) => [n, toGeminiSchema(s)]));
    else if (k === 'items') out.items = toGeminiSchema(v);
    else if (k === 'type' && Array.isArray(v)) { out.type = v.find((x) => x !== 'null') || 'string'; if (v.includes('null')) out.nullable = true; }
    else out[k] = v;
  }
  return out;
}

function thinkingConfig(model, effort) {
  // Gemini 2.5 takes a token budget; Gemini 3 and later take a level
  if (/^gemini-2\./.test(model)) return { thinkingBudget: effort === 'low' ? 0 : -1, includeThoughts: effort !== 'low' };
  return { thinkingLevel: ['low', 'medium', 'high'].includes(effort) ? effort : 'medium', includeThoughts: true };
}

function apiError(status, body) {
  const msg = body?.error?.message || `HTTP ${status}`;
  if (status === 429) return new AIError('Gemini is rate limiting requests (the free tier has per-minute and per-day limits). Try again shortly.', { status: 429, code: 'rate_limit' });
  if (status === 401 || status === 403 || /api key/i.test(msg)) return new AIError('Gemini rejected the API key. Check GEMINI_API_KEY on the server.', { status: 502, code: 'auth' });
  if (status === 404) return new AIError(`Gemini does not offer this model: ${msg}`, { status: 502, code: 'bad_request' });
  if (status === 400) return new AIError(`Gemini could not process the request: ${msg}`, { status: 502, code: 'bad_request' });
  return new AIError(`Gemini API error ${status}: ${msg}`, { status: 502, code: 'api' });
}

const textOf = (content) => (typeof content === 'string' ? content : (content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));

export class GeminiProvider {
  constructor(config, { fetchImpl = fetch } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.name = 'Gemini';
    this.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 };
  }

  available() { return this.config.ai.enabled !== false && !!this.config.ai.geminiKey; }

  status() { return { connected: this.available(), provider: 'gemini', name: 'Gemini', model: this.config.ai.model, fallbacks: false }; }

  /** One streamed generateContent call; calls onPart for every part as it arrives. */
  async stream(model, body, { signal, onPart }) {
    const url = `${this.config.ai.geminiBaseUrl}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await this.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': this.config.ai.geminiKey }, body: JSON.stringify(body), signal });
      } catch (e) {
        if (signal?.aborted) throw new AIError('Request cancelled.', { status: 499, code: 'aborted' });
        if (attempt < 2) continue;
        throw new AIError(`Could not reach the Gemini API from the server: ${e.message}`, { status: 502, code: 'connection' });
      }
      if (res.status >= 500 && attempt < 2) { await res.body?.cancel(); await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
      break;
    }
    if (!res.ok) { let b = null; try { b = await res.json(); } catch { /* not JSON */ } throw apiError(res.status, b); }

    const parts = [];
    let finishReason = null;
    let blockReason = null;
    let usage = null;
    const handle = (chunk) => {
      if (chunk.promptFeedback?.blockReason) blockReason = chunk.promptFeedback.blockReason;
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
      const cand = chunk.candidates?.[0];
      if (!cand) return;
      for (const p of cand.content?.parts || []) { parts.push(p); onPart(p); }
      if (cand.finishReason) finishReason = cand.finishReason;
    };
    const decoder = new TextDecoder();
    let buf = '';
    try {
      for await (const bytes of res.body) {
        buf = (buf + decoder.decode(bytes, { stream: true })).replace(/\r\n/g, '\n');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const event = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = event.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
          if (data) handle(JSON.parse(data));
        }
      }
      const rest = buf.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (rest) handle(JSON.parse(rest));
    } catch (e) {
      if (signal?.aborted) throw new AIError('Request cancelled.', { status: 499, code: 'aborted' });
      throw new AIError(`The Gemini response stream broke off: ${e.message}`, { status: 502, code: 'connection' });
    }
    return { parts, finishReason, blockReason, usage };
  }

  /** Same contract as ClaudeProvider.run. */
  async run({ system, messages, tools = [], effort = 'medium', maxTokens, format, model, onEvent = () => {}, signal, maxIterations = 14 }) {
    const mdl = model || this.config.ai.model;
    const byName = new Map(tools.map((t) => [t.name, t]));
    const contents = messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: textOf(m.content) }] }));
    const body = {
      systemInstruction: { parts: [{ text: textOf(system) }] },
      contents,
      generationConfig: {
        maxOutputTokens: maxTokens || this.config.ai.maxTokens,
        thinkingConfig: thinkingConfig(mdl, effort),
        ...(format?.type === 'json_schema' ? { responseMimeType: 'application/json', responseJsonSchema: format.schema } : {}),
      },
    };
    if (tools.length) body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.input_schema) })) }];
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let last = null;
    let callSeq = 0;
    for (let iter = 0; iter < maxIterations; iter++) {
      const calls = [];
      last = await this.stream(mdl, body, {
        signal,
        onPart: (p) => {
          if (p.thought && p.text) onEvent({ type: 'thinking', delta: p.text });
          else if (p.text) onEvent({ type: 'text', delta: p.text });
          if (p.functionCall) {
            const id = p.functionCall.id || `call_${++callSeq}`;
            calls.push({ id, name: p.functionCall.name, args: p.functionCall.args || {}, hasId: !!p.functionCall.id });
            onEvent({ type: 'tool_start', id, name: p.functionCall.name });
          }
        },
      });
      this.usage.requests++;
      const u = last.usage || {};
      const add = { input: u.promptTokenCount || 0, output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), cacheRead: u.cachedContentTokenCount || 0 };
      for (const [k, v] of Object.entries(add)) { usage[k] += v; this.usage[k] += v; }

      if (last.blockReason || BLOCKED.has(last.finishReason)) {
        const why = last.blockReason || last.finishReason;
        throw new AIError(`Gemini declined this request (${why}).`, { status: 422, code: 'refusal', details: { reason: why } });
      }
      if (!calls.length) break;
      if (last.finishReason === 'MAX_TOKENS') throw new AIError('The model ran out of output tokens while writing a tool call. Try a smaller request.', { status: 502, code: 'truncated' });
      // the model's turn goes back exactly as it arrived (thought signatures included)
      contents.push({ role: 'model', parts: last.parts });
      const responses = [];
      for (const call of calls) {
        const tool = byName.get(call.name);
        let content;
        let isError = false;
        if (!tool) { content = `Unknown tool ${call.name}`; isError = true; }
        else {
          const problem = tool.validate ? tool.validate(call.args) : null;
          if (problem) { content = JSON.stringify({ INVALID_JSON: problem }); isError = true; }
          else {
            try {
              const out = await tool.run(call.args, { id: call.id });
              if (out && typeof out === 'object' && out.isError) { isError = true; content = out.content; }
              else content = typeof out === 'string' ? out : JSON.stringify(out);
            } catch (e) { content = `Tool failed: ${e.message}`; isError = true; }
          }
        }
        if (typeof content === 'string' && content.length > 60_000) content = `${content.slice(0, 60_000)}\n[truncated]`;
        onEvent({ type: 'tool_result', id: call.id, name: call.name, input: call.args, isError, summary: typeof content === 'string' ? content.slice(0, 300) : '' });
        responses.push({ functionResponse: { name: call.name, ...(call.hasId ? { id: call.id } : {}), response: isError ? { error: content } : { result: content } } });
      }
      contents.push({ role: 'user', parts: responses });
    }
    const text = (last?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join('');
    return { message: last, text, messages: contents, usage, fallbackUsed: null, stopReason: last?.finishReason, model: mdl };
  }
}
