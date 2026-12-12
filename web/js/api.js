// API client: JSON requests with the CSRF header, and SSE over POST.
import { emit } from './store.js';

let csrf = null;
export function setCsrf(token) { csrf = token; }

export class ApiError extends Error {
  constructor(message, status, code = null) { super(message); this.status = status; this.code = code; }
}

function headers(json) {
  const h = {};
  if (json) h['content-type'] = 'application/json';
  if (csrf) h['x-csrf-token'] = csrf;
  return h;
}

async function failure(res) {
  let msg = `Request failed (${res.status})`;
  try { const d = await res.json(); if (d?.error) msg = d.error; } catch { /* not JSON */ }
  if (res.status === 401) emit('auth:expired');
  return new ApiError(msg, res.status);
}

export async function api(method, url, body, { signal } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers: headers(body !== undefined), body: body !== undefined ? JSON.stringify(body) : undefined, credentials: 'same-origin', signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError('Cannot reach the LegacyPilot server. Check that it is running.', 0);
  }
  if (!res.ok) throw await failure(res);
  const type = res.headers.get('content-type') || '';
  return type.includes('application/json') ? res.json() : res.text();
}

export const get = (url) => api('GET', url);
export const post = (url, body = {}, opts) => api('POST', url, body, opts);
export const put = (url, body = {}) => api('PUT', url, body);
export const patch = (url, body = {}) => api('PATCH', url, body);
export const del = (url) => api('DELETE', url);

/** POST and read a text/event-stream response, calling onEvent(name, data) per event. */
export async function stream(url, body, onEvent, signal) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: headers(true), body: JSON.stringify(body || {}), credentials: 'same-origin', signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError('Cannot reach the LegacyPilot server. Check that it is running.', 0);
  }
  if (!res.ok) throw await failure(res);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (!block || block.startsWith(':')) continue;
      const ev = block.match(/^event: (.*)$/m)?.[1] || 'message';
      const data = block.match(/^data: (.*)$/m)?.[1];
      try { onEvent(ev, data ? JSON.parse(data) : null); } catch (err) { console.error('stream handler failed', err); }
    }
  }
}

export const q = (params) => new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null)).toString();
