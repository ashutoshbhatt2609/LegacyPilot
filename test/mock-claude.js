// A local stand-in for the Claude Messages API. It answers POST /v1/messages
// with scripted streaming responses (text, thinking, tool calls, fallback
// blocks, refusals or HTTP errors) and records every request, so the assistant
// can be tested end to end without credentials or network access.
import http from 'node:http';

const chunks = (s, size = 24) => {
  const out = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out.length ? out : [''];
};

function* streamEvents(reply, body, n) {
  const content = reply.content || [];
  const stop = reply.stop_reason || (content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn');
  yield {
    type: 'message_start',
    message: {
      id: `msg_mock_${n}`, type: 'message', role: 'assistant', model: body?.model || 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 1200, output_tokens: 1, cache_creation_input_tokens: n ? 0 : 900, cache_read_input_tokens: n ? 900 : 0 },
    },
  };
  for (const [index, block] of content.entries()) {
    if (block.type === 'text') {
      yield { type: 'content_block_start', index, content_block: { type: 'text', text: '' } };
      for (const text of chunks(block.text)) yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text } };
    } else if (block.type === 'thinking') {
      yield { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } };
      for (const thinking of chunks(block.thinking)) yield { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } };
      yield { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'mock-signature' } };
    } else if (block.type === 'tool_use') {
      yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } };
      for (const partial_json of chunks(JSON.stringify(block.input), 40)) yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } };
    } else {
      yield { type: 'content_block_start', index, content_block: block };
    }
    yield { type: 'content_block_stop', index };
  }
  yield {
    type: 'message_delta',
    delta: { stop_reason: stop, stop_sequence: null, ...(reply.stop_details ? { stop_details: reply.stop_details } : {}) },
    usage: { output_tokens: 180, ...(reply.iterations ? { iterations: reply.iterations } : {}) },
  };
  yield { type: 'message_stop' };
}

/**
 * Start the mock. `script` is an array of replies (one per request, in order)
 * or a function (body, index) -> reply. A reply is { content: [blocks],
 * stop_reason?, stop_details?, iterations? } or { status, error } for an HTTP error.
 */
export async function startMockClaude(script) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* recorded as null */ }
      const n = requests.length;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const fail = (status, type, message) => {
        res.writeHead(status, { 'content-type': 'application/json', 'request-id': `req_mock_${n}` });
        res.end(JSON.stringify({ type: 'error', error: { type, message } }));
      };
      if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) return fail(404, 'not_found_error', `No mock for ${req.method} ${req.url}`);
      const reply = typeof script === 'function' ? script(body, n) : script[n];
      if (!reply) return fail(500, 'api_error', `The mock has no reply for request ${n + 1}`);
      if (reply.status) return fail(reply.status, reply.error?.type || 'api_error', reply.error?.message || 'error');
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'request-id': `req_mock_${n}` });
      for (const ev of streamEvents(reply, body, n)) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

/** The tool_result blocks the client sent back in a request. */
export function toolResults(body) {
  const last = body?.messages?.[body.messages.length - 1];
  return Array.isArray(last?.content) ? last.content.filter((b) => b.type === 'tool_result') : [];
}

/** Text of a tool_result block (string or text blocks). */
export function resultText(block) {
  return typeof block.content === 'string' ? block.content : (block.content || []).map((b) => b.text || '').join('');
}
