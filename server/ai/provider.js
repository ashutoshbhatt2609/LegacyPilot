// Claude provider: streaming manual tool loop on the Messages API with
// server-side fallbacks, prompt caching, effort control and typed errors.
import Anthropic from '@anthropic-ai/sdk';

export class AIError extends Error {
  constructor(message, { status = 502, code = 'ai_error', details = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

class TruncatedToolInput extends Error {}

export function describeApiError(err) {
  if (err instanceof AIError) return err;
  if (err instanceof Anthropic.AuthenticationError) return new AIError('Claude rejected the credentials. Run `ant auth login` or set ANTHROPIC_API_KEY on the server.', { status: 502, code: 'auth' });
  if (err instanceof Anthropic.PermissionDeniedError) return new AIError('These Claude credentials are not allowed to use this model.', { status: 502, code: 'permission' });
  if (err instanceof Anthropic.RateLimitError) return new AIError('Claude is rate limiting requests right now. Try again shortly.', { status: 429, code: 'rate_limit' });
  if (err instanceof Anthropic.BadRequestError) return new AIError(`Claude could not process the request: ${err.message}`, { status: 502, code: 'bad_request' });
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new AIError('The request to Claude timed out.', { status: 504, code: 'timeout' });
  if (err instanceof Anthropic.APIUserAbortError) return new AIError('Request cancelled.', { status: 499, code: 'aborted' });
  if (err instanceof Anthropic.APIConnectionError) return new AIError('Could not reach the Claude API from the server.', { status: 502, code: 'connection' });
  if (err instanceof Anthropic.APIError) return new AIError(`Claude API error${err.status ? ` ${err.status}` : ''}: ${err.message}`, { status: 502, code: 'api' });
  if (err instanceof TruncatedToolInput) return new AIError(err.message, { status: 502, code: 'truncated' });
  return new AIError(err?.message || 'Unexpected AI error', { status: 500, code: 'internal' });
}

export class ClaudeProvider {
  constructor(config) {
    this.config = config;
    this._client = null;
    this.name = 'Claude';
    this.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 };
  }

  get client() {
    if (!this._client) this._client = new Anthropic({ maxRetries: 2, timeout: 10 * 60_000 });
    return this._client;
  }

  /** Credentials are resolved by the SDK: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile. */
  available() {
    if (this.config.ai.enabled === false) return false;
    try {
      const c = this.client;
      return !!(c.apiKey || c.authToken || c.credentials);
    } catch {
      return false;
    }
  }

  status() {
    return { connected: this.available(), provider: 'claude', name: 'Claude', model: this.config.ai.model, fallbacks: this.config.ai.fallbacks };
  }

  params({ system, messages, tools, effort, maxTokens, format, model }) {
    const p = {
      model: model || this.config.ai.model,
      max_tokens: maxTokens || this.config.ai.maxTokens,
      system,
      messages,
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: effort || 'medium', ...(format ? { format } : {}) },
      cache_control: { type: 'ephemeral' },
    };
    if (tools?.length) p.tools = tools;
    if (this.config.ai.fallbacks) { p.betas = ['server-side-fallback-2026-07-01']; p.fallbacks = 'default'; }
    return p;
  }

  /**
   * Run a conversation turn, executing client tools until the model stops.
   * @param {object} o
   * @param {Array} o.tools  [{ name, description, input_schema, validate(input) -> string|null, run(input) -> Promise<string|object> }]
   * @param {Function} o.onEvent ({type:'text'|'thinking'|'tool_start'|'tool_input'|'tool_result', ...})
   */
  async run({ system, messages, tools = [], effort = 'medium', maxTokens, format, model, onEvent = () => {}, signal, maxIterations = 14 }) {
    const apiTools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, eager_input_streaming: true }));
    const byName = new Map(tools.map((t) => [t.name, t]));
    const convo = [...messages];
    let last = null;
    let fallbackUsed = null;
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (let iter = 0; iter < maxIterations; iter++) {
      let msg;
      for (let attempt = 0; ; attempt++) {
        const stream = this.client.beta.messages.stream(this.params({ system, messages: convo, tools: apiTools, effort, maxTokens, format, model }), { signal });
        stream.on('text', (delta) => onEvent({ type: 'text', delta }));
        stream.on('thinking', (delta) => onEvent({ type: 'thinking', delta }));
        stream.on('streamEvent', (ev) => {
          if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') onEvent({ type: 'tool_start', id: ev.content_block.id, name: ev.content_block.name });
        });
        stream.on('inputJson', (partial) => onEvent({ type: 'tool_input', delta: partial }));
        try {
          msg = await stream.finalMessage();
          break;
        } catch (err) {
          if (err instanceof Anthropic.APIError || attempt >= 2 || signal?.aborted) throw describeApiError(err);
          onEvent({ type: 'notice', message: 'Connection interrupted, retrying the turn' });
        }
      }
      last = msg;
      this.usage.requests++;
      const u = msg.usage || {};
      for (const [k, f] of [['input', 'input_tokens'], ['output', 'output_tokens'], ['cacheRead', 'cache_read_input_tokens'], ['cacheWrite', 'cache_creation_input_tokens']]) { usage[k] += u[f] || 0; this.usage[k] += u[f] || 0; }
      if ((u.iterations || []).some((x) => x.type === 'fallback_message')) fallbackUsed = msg.model;
      for (const b of msg.content) if (b.type === 'fallback') onEvent({ type: 'notice', message: `${b.from?.model} declined; ${b.to?.model} continued` });

      if (msg.stop_reason === 'refusal') {
        const d = msg.stop_details;
        throw new AIError(`Claude declined this request${d?.explanation ? `: ${d.explanation}` : '.'}`, { status: 422, code: 'refusal', details: d });
      }
      const toolUses = msg.content.filter((b) => b.type === 'tool_use');
      if (msg.stop_reason === 'pause_turn') { convo.push({ role: 'assistant', content: msg.content }); continue; }
      if (!toolUses.length) break;
      if (msg.stop_reason === 'max_tokens') throw new TruncatedToolInput('The model ran out of output tokens while writing a tool call. Try a smaller request.');
      convo.push({ role: 'assistant', content: msg.content });
      const results = [];
      for (const tu of toolUses) {
        const tool = byName.get(tu.name);
        let content;
        let isError = false;
        if (!tool) { content = `Unknown tool ${tu.name}`; isError = true; }
        else {
          const problem = tool.validate ? tool.validate(tu.input) : null;
          if (problem) { content = JSON.stringify({ INVALID_JSON: problem }); isError = true; }
          else {
            try {
              const out = await tool.run(tu.input, { id: tu.id });
              if (out && typeof out === 'object' && out.isError) { isError = true; content = out.content; }
              else content = typeof out === 'string' ? out : JSON.stringify(out);
            } catch (e) { content = `Tool failed: ${e.message}`; isError = true; }
          }
        }
        if (typeof content === 'string' && content.length > 60_000) content = `${content.slice(0, 60_000)}\n[truncated]`;
        onEvent({ type: 'tool_result', id: tu.id, name: tu.name, input: tu.input, isError, summary: typeof content === 'string' ? content.slice(0, 300) : '' });
        results.push({ type: 'tool_result', tool_use_id: tu.id, content, ...(isError ? { is_error: true } : {}) });
      }
      convo.push({ role: 'user', content: results });
    }
    const text = (last?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    return { message: last, text, messages: convo, usage, fallbackUsed, stopReason: last?.stop_reason, model: last?.model };
  }
}
