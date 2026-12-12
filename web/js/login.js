// Sign-in screen: Google OpenID Connect, or local single-user mode.
import { h, icon, logoMark, clear } from './dom.js';
import { post } from './api.js';
import { aiName } from './checks.js';

function googleMark() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 48 48');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.innerHTML = '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>';
  return svg;
}

const FEATURES = [
  ['layers', 'Understands the whole codebase', 'Copybooks, data layouts, CALL chains and COMMON blocks are indexed, so answers cite real files and lines.'],
  ['git-compare', 'Changes you review as diffs', 'Every proposed edit is compiled, checked for column rules and compared against the original before you accept it.'],
  ['flask-conical', 'Regression suites in one step', 'Boundary cases from PICTURE clauses and conditions, run on a byte-accurate COBOL runtime and gfortran.'],
];

export function renderLogin(root, session) {
  const params = new URLSearchParams(location.search);
  const error = params.get('auth_error');
  if (error) history.replaceState(null, '', '/');
  const google = session.authMode === 'google';
  const status = h('div');
  const signIn = google
    ? h('a', { class: 'btn btn-lg btn-block', href: '/auth/google' }, googleMark(), 'Continue with Google')
    : h('button', {
      class: 'btn btn-primary btn-lg btn-block',
      onClick: async (e) => {
        e.currentTarget.disabled = true;
        try { await post('/auth/local'); location.reload(); } catch (err) { clear(status).append(h('div', { class: 'notice error' }, icon('circle-alert', 16), err.message)); e.currentTarget.disabled = false; }
      },
    }, icon('log-in', 16), 'Continue as local developer');

  clear(root).append(h('div', { class: 'login' },
    h('div', { class: 'login-side' },
      h('div', { class: 'logo' }, logoMark(26), 'LegacyPilot'),
      h('div', { class: 'pitch' },
        h('h1', null, 'Maintain COBOL and FORTRAN with confidence.'),
        h('p', null, 'An assistant that reads your programs, copybooks and data definitions, explains business rules, proposes validated changes and builds the tests that prove behaviour is preserved.'),
        h('div', { class: 'feature-list' }, FEATURES.map(([ic, t, d]) => h('div', null, icon(ic, 18), h('div', null, h('div', { class: 't' }, t), h('div', { class: 'd' }, d)))))),
      h('div', { class: 'muted small' }, `Version ${session.version}`)),
    h('div', { class: 'login-main' },
      h('div', { class: 'login-card' },
        h('h2', null, 'Sign in'),
        h('p', null, google ? 'Use your Google account to open your workspace.' : 'This server runs in local mode for a single developer.'),
        signIn,
        status,
        error ? h('div', { class: 'notice error' }, icon('circle-alert', 16), error) : null,
        google
          ? h('div', { class: 'notice' }, icon('lock', 16), h('span', null, 'LegacyPilot only receives your name, email address and profile picture from Google. Access may be limited to approved accounts.'))
          : h('div', { class: 'notice' }, icon('lock', 16), h('span', null, 'Local mode accepts connections from this computer only. Configure Google sign-in to share the server with a team.')),
        !session.ai.connected ? h('div', { class: 'notice warn' }, icon('triangle-alert', 16), h('span', null, `${aiName(session.ai)} is not connected on this server yet. Analysis, tests and diff review work; AI answers need `, ...(session.ai.provider === 'gemini' ? [h('code', null, 'GEMINI_API_KEY')] : [h('code', null, 'ant auth login'), ' or ', h('code', null, 'ANTHROPIC_API_KEY')]), ' on the server.')) : null))));
}
