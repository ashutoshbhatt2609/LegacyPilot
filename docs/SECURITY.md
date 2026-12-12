# Security

LegacyPilot holds source code, runs it, and sends parts of it to a model provider. This page describes the controls in place for each of those, and what to check before you deploy for a team.

## Deployment modes

| Mode | Intended for | Sign-in | Native execution |
|---|---|---|---|
| `local` (default) | One developer on their own machine | None. The server binds to `127.0.0.1` and rejects foreign `Host` headers | On by default |
| `google` | A team server behind TLS | Google OpenID Connect with an allowlist | Off by default |

At start-up the server prints the mode, the AI status and whether native execution is allowed. It warns when local mode is bound to a non-loopback address.

## Authentication and sessions

- **Google sign-in** uses the authorization code flow with PKCE (S256), a random `state` and a `nonce`. These are kept for ten minutes in an HMAC-signed, HttpOnly cookie scoped to `/auth`.
- **ID tokens** are verified locally: RS256 signature against Google's published keys (cached according to their `Cache-Control`), issuer, audience, expiry, issue time and nonce. The email must be verified by Google.
- **Allowlists**: `ALLOWED_EMAILS` and `ALLOWED_DOMAINS` (checked against the email domain and Google's `hd` claim) decide who may sign in. Denied attempts are logged with the domain only.
- **Tests**: [test/auth.test.js](../test/auth.test.js) runs the whole flow against a stand-in for Google and checks that each of these is enforced: a wrong `state`, a missing, forged or foreign flow cookie, a token signed by another key, `alg: none` and HS256 tokens, another issuer or audience, expired or future tokens, a reused nonce, an unverified email, the allowlists and the rate limit. Key rotation is covered too.
- **Sessions** are 256-bit random tokens in an `HttpOnly`, `SameSite=Lax` cookie, `Secure` when `PUBLIC_URL` is https. The database stores only the SHA-256 hash of each token, so a copy of the database cannot be used to sign in. Sessions expire after `SESSION_TTL_HOURS` and are purged every hour.
- **The session secret** (for signing the sign-in flow cookie) comes from `SESSION_SECRET`, or is generated into `DATA_DIR/.session-secret` with mode 0600. It must be at least 32 characters.

## Requests

- **CSRF**: state-changing requests must carry the session's CSRF token in `X-CSRF-Token`, compared in constant time. They must also come from the server's own origin, checked with `Origin`, or `Sec-Fetch-Site` when `Origin` is absent. This comes on top of `SameSite=Lax`.
- **DNS rebinding**: in local mode, requests whose `Host` is not `localhost`, `127.0.0.1`, `[::1]` or the public host get `421`.
- **Headers**:
  - Content Security Policy: `default-src 'self'`, `script-src 'self'` (no inline or third-party scripts), `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, `form-action 'self' https://accounts.google.com`. Inline styles are allowed because the Monaco editor sets them.
  - `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy: same-origin`, and a `Permissions-Policy` that denies camera, microphone, geolocation, payment and USB.
  - `Strict-Transport-Security` on https.
- **Input**: request bodies are capped (2 MB, or 60 MB for project creation and import), and every field is type- and length-checked. Settings are validated against an allowlist of keys and values.
- **Rate limits**: per user (per IP when signed out), per minute: AI and execution requests (default 20), all API requests (600), and sign-in requests (30).
- **Errors**: clients receive a message, never a stack trace. Server errors are logged on the server.
- **Ownership**: every project, chat, proposal and suite lookup is scoped to the signed-in user, and IDs of other users' objects return `404`.

## Files

- Paths are normalised to project-relative POSIX form. Absolute paths, `..`, empty segments, hidden names (starting with `.`), NUL bytes and unusual characters are rejected.
- Writes resolve the real path of the target folder and refuse anything outside the project root. Symbolic links in a project are ignored when it is loaded.
- Limits: 2,000 files and 50 MB per project, 1 MB per file, and `MAX_PROJECTS_PER_USER` projects. Imports skip unsupported, hidden and oversized files.
- Saves with a base hash fail with `409` if the file changed since it was read. Proposals become stale, and cannot be accepted, if their file changed after they were made.

## Running code

- **COBOL** runs on the built-in interpreter inside the server process. It has no access to the file system beyond the project's own data files, and is limited to 5 million statements and 10 seconds per program run (2 million statements and 8 seconds per test case).
- **FORTRAN** is compiled and run with gfortran only when `ALLOW_NATIVE_EXEC` is on. Child processes are started without a shell, with a minimal environment (`PATH` with system folders, locale; no API keys, tokens or secrets), a timeout, a 1 MB output cap, and a fresh temporary directory that is removed afterwards.
- With Google sign-in, native execution is off by default. Turn it on only if every allowed user may run code on the server. Running the server in the provided container (unprivileged user, read-only root filesystem, no capabilities, `no-new-privileges`) limits what a program can reach. Programs are compiled and run in a fresh folder under `/tmp`, a size-limited tmpfs; it allows execution because compiled FORTRAN programs and test drivers run there. The application files are on the read-only root filesystem, and projects and the database live on the data volume.

## The assistant

- **Tools**: Claude explores the project through tools that cannot modify anything: list, read and search files, find symbols and references, describe data, program facts, diagnostics, test runs and program runs.
- **Proposals**: the only way the model can change code is `propose_edit`, which stores a proposal with its validation report. A person reviews the diff and accepts or rejects it. Acceptances are recorded in the audit log with whether the developer edited the proposal first.
- **Prompt injection**: comments in source code can contain instructions aimed at the model. They cannot cause a write, a network call or command execution beyond the read-only tools, because every change goes through review.
- **Rendering**: model output is rendered as Markdown and sanitised with DOMPurify. Forms, inputs, buttons, images and inline styles are removed. Only `http(s)` links are kept, and they open with `noopener noreferrer`.
- **Data sent to Anthropic**: only when a Claude feature is used. That covers the user's messages, a map of the project, the open file and selection, and the file contents and analysis results the model requests through its tools. `LP_AI=off` disables every call. The API key or `ant` profile stays on the server and is never passed to child processes.
- **Data sent to Google (Gemini)**: with `LP_AI_PROVIDER=gemini` the same content goes to the Gemini API instead, authenticated with `GEMINI_API_KEY`, which stays on the server like the Anthropic credentials. On Gemini's free tier, Google states that content is used to improve its products; the app says so in Settings, `legacypilot info` and the startup log. Use a paid key for code that must not leave your control.

## Privacy and audit

- The database (`DATA_DIR/legacypilot.db`) keeps users (email, name, picture URL), sessions (hashed), projects, chats, proposals and an audit log of sign-ins, saves, renames, deletes, runs, test runs and proposal decisions.
- Users can see their activity under **Account** and delete their account. Deletion removes their projects, files, chats, proposals and sessions.
- There is no telemetry. The editor, fonts and icons are served by LegacyPilot itself.

## Dependencies

- Runtime dependencies are few: Express, the Anthropic SDK, the Monaco editor, marked, DOMPurify, two font packages and an icon set. `npm audit` reports no known vulnerabilities, and CI fails on new high-severity advisories.
- monaco-editor pins an older DOMPurify release. `package.json` overrides it with the patched version that LegacyPilot uses for its own Markdown rendering. The editor bundle served to browsers contains its own inlined copy, which Monaco uses to render Markdown in hovers. Monaco never turns on the `SAFE_FOR_TEMPLATES` option that the advisories for that release concern, and the Content Security Policy blocks inline scripts in any case.

## Deployment checklist

1. Serve over https and set `PUBLIC_URL=https://…`, which turns on Secure cookies and HSTS.
2. Set `AUTH_MODE=google` with `ALLOWED_DOMAINS` or `ALLOWED_EMAILS`.
3. Set `TRUST_PROXY=true` only behind your own reverse proxy, which makes rate limits use the client address.
4. Keep `ALLOW_NATIVE_EXEC=false` unless all users are trusted, or run the container with the provided hardening.
5. Back up `DATA_DIR`. It holds the database, the projects and the session secret. Set `SESSION_SECRET` explicitly if several instances share the data.
6. Keep the port private and expose only the reverse proxy. The compose file binds to `127.0.0.1`.
7. Run `npm audit --omit=dev` when you update dependencies.

## Reporting a vulnerability

Please report security issues privately to the maintainers rather than in a public issue. Include the version (`GET /healthz`), the configuration mode and steps to reproduce.
