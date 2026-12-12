# HTTP API

The web IDE talks to the server through this JSON API. Other clients can use it the same way, for example a script that runs the regression suites of a hosted project.

## Conventions

- **Base URL**: the server's `PUBLIC_URL`. Everything under `/api` needs a signed-in session.
- **Sessions**: a session is the `lp_session` cookie, set by `POST /auth/local` (local mode) or by the Google sign-in redirect.
- **CSRF**: every `POST`, `PUT`, `PATCH` and `DELETE` must send the session's CSRF token in `X-CSRF-Token` (read it from `GET /api/session`). It must come from the server's own origin (`Origin` header, or `Sec-Fetch-Site: same-origin`). Requests from other origins get `403`.
- **Bodies**: JSON, at most 2 MB, or 60 MB for `POST /api/projects` and `POST /api/projects/:pid/import`.
- **Errors**: a status code and `{ "error": "message" }`. Server errors never include stack traces.
- **Rate limits**: fixed one-minute windows per user. Responses carry `RateLimit-Limit` and `RateLimit-Remaining`; `429` adds `Retry-After`. The buckets are `api` (all of `/api`), `ai` (marked **AI** below; it also covers runs and test runs, which execute code) and `auth`.
- **Identifiers**: projects are `prj_…`. File paths are project-relative with forward slashes, such as `cobol/src/INTCALC.cbl`; `..`, absolute paths and hidden segments are rejected.
- **Positions**: lines and columns are 1-based.

## Session and sign-in

| Method and path | Description |
|---|---|
| `GET /healthz` | `{ ok, version }`. No session needed |
| `GET /api/session` | `{ user, csrf, authMode, version, ai: { connected, provider, name, model, fallbacks }, features: { nativeExec, gfortran, cobolRuntime }, commands }`. `user` is `null` when signed out |
| `POST /auth/local` | Local mode only: starts the single-user session |
| `GET /auth/google` | Starts Google sign-in (authorization code with PKCE, state and nonce) |
| `GET /auth/google/callback` | Google's redirect target. Verifies the ID token and the allowlist, then redirects to `/` (with `?auth_error=` on failure) |
| `POST /auth/logout` | Ends the session |

## Settings and account

| Method and path | Description |
|---|---|
| `GET /api/settings` | The user's settings |
| `PUT /api/settings` | Partial update. Keys: `effort` (`low`, `medium`, `high`), `inlineSuggestions` (`off`, `manual`, `auto`), `theme` (`light`, `dark`, `system`), `editorFontSize` (11-20), `wordWrap`, `minimap`, `showReasoning` (booleans). Unknown keys or values are rejected |
| `GET /api/account/activity` | The last 100 audit entries: sign-ins, saves, runs, proposals accepted or rejected, and so on |
| `DELETE /api/account` | Deletes the user, their projects, chats, proposals and sessions |

## Languages

| Method and path | Description |
|---|---|
| `GET /api/languages` | Registered languages: `{ id, name, extensions, grammar, comment, editor, variants, builtIn }`. `grammar` is a Monaco Monarch definition and `editor` holds optional hints (`wordPattern`, `lineComment`, `rulers`) |

## Projects and files

| Method and path | Description |
|---|---|
| `GET /api/projects` | The user's projects |
| `POST /api/projects` | `{ source: "empty" \| "sample" \| "import", name?, files? }`. With `import`, `files` is `[{ path, text }]`; unsupported or oversized files are skipped, and a common top-level folder is removed. Returns the project (`201`) |
| `GET /api/projects/:pid` | `{ project, stats, files }`. `stats` has `files`, `lines`, `byLanguage`, `programs`, `copybooks`, `fortranUnits`; each file has `path`, `size`, `lines`, `language` and `kind` |
| `PATCH /api/projects/:pid` | `{ name }` |
| `DELETE /api/projects/:pid` | Deletes the project and its files |
| `POST /api/projects/:pid/import` | `{ files: [{ path, text }] }` adds files to a project |
| `GET /api/projects/:pid/files/content?path=` | `{ path, content, hash, language }` |
| `GET /api/projects/:pid/files/raw?path=` | The file as an attachment |
| `PUT /api/projects/:pid/files` | `{ path, content, baseHash? }` creates or saves a file. With `baseHash`, the save fails with `409` if the file changed since it was read |
| `POST /api/projects/:pid/files/rename` | `{ from, to }` |
| `DELETE /api/projects/:pid/files?path=` | Deletes a file |
| `GET /api/projects/:pid/search?q=&regex=1&case=1` | Text search across the project (up to 300 hits): `[{ file, line, col, endCol, text }]` |

Limits: 2,000 files and 50 MB per project, and 1 MB per file.

## Analysis

All analysis routes take `path`. Hover, definition, references and completions also take `line` and `col`.

| Method and path | Description |
|---|---|
| `GET …/analysis/hover` | `{ markdown }` or `{ markdown: null }` |
| `GET …/analysis/definition` | `[{ file, line, col }]` |
| `GET …/analysis/references` | `[{ file, line, col, endCol }]` |
| `GET …/analysis/completions` | `[{ label, kind, detail }]` (optional `prefix`) |
| `GET …/analysis/outline` | Tree of `{ kind, name, line, detail, children }` |
| `GET …/analysis/layouts` | COBOL record layouts: `[{ name, file, line, size, rows: [{ level, name, picture, usage, offset, size, … }] }]` |
| `GET …/analysis/diagnostics` | `[{ severity, code, message, file, line, col, endCol, source }]` for one file. `severity` is `error`, `warning`, `info` or `hint`, and `source` is `gfortran` for compiler messages |
| `GET /api/projects/:pid/analysis/problems` | Diagnostics for every source file |
| `GET /api/projects/:pid/analysis/graph` | `{ nodes: [{ id, label, kind, language, file }], edges: [{ from, to, kind }] }`. Edge kinds: `calls`, `includes`, `reads/writes`, `uses`, `contains`, and `runs` from plugins |
| `GET …/analysis/impact` | `{ direct: [file], transitive: [file] }` |
| `GET /api/projects/:pid/analysis/symbols` | `[{ name, kind, file, line, container?, language }]` |

`…` stands for `/api/projects/:pid`.

## Running and verifying

| Method and path | Description |
|---|---|
| `POST /api/projects/:pid/run` (**AI** bucket) | `{ path }` runs a main program. Returns `{ status, error, stdout, stderr?, returnCode, ms, files?, coverage?, steps?, engine, diagnostics? }`. COBOL runs on the built-in runtime against the project's data files. FORTRAN is compiled with gfortran when `ALLOW_NATIVE_EXEC` allows it |
| `POST /api/projects/:pid/verify` (**AI** bucket) | `{ path, content }` validates a changed version against the saved file. See below for the report |

Validation report (`verify`, and `validation` in proposals):

```json
{
  "file": "cobol/src/INTCALC.cbl",
  "language": "cobol",
  "syntax": { "ok": true, "newErrors": [], "newWarnings": [], "resolved": 0, "compiler": null },
  "behaviour": {
    "scope": "program", "equivalent": false, "total": 35,
    "mismatches": [{ "id": "C12", "title": "Balance at upper limit of tier 2", "program": "INTCALC", "inputs": { "…": "…" }, "diffs": [{ "field": "INT-AMOUNT", "expected": "41.66", "actual": "83.33" }] }]
  },
  "impact": { "direct": ["cobol/src/MTHEND.cbl"], "transitive": [] },
  "notes": []
}
```

## Test suites

| Method and path | Description |
|---|---|
| `GET /api/projects/:pid/tests` | Saved suites: `[{ key, language, file, unit, mode, cases, aiCases, coverage, createdAt, findings, lastRun }]` |
| `GET /api/projects/:pid/tests/targets?path=` | Units in a file: `[{ unit, kind, callable, mode?, reason }]` |
| `POST /api/projects/:pid/tests` (**AI** bucket) | `{ path, unit }` generates and saves a suite: `{ key, summary, suite }` (`201`) |
| `GET /api/projects/:pid/tests/:key` | The suite: target, inputs, outputs, and cases with expected results |
| `POST /api/projects/:pid/tests/:key/run` (**AI** bucket) | `{ passed, failed, total, cases: [{ id, title, ok, diffs, actual }], at, ms }`, or `{ error, diagnostics? }` |
| `GET /api/projects/:pid/tests/:key/driver` | `{ name, text }`: a standalone COBOL or FORTRAN driver for a called unit |
| `POST /api/projects/:pid/tests/:key/driver` | Saves the driver under `tests/` |
| `POST /api/projects/:pid/tests/:key/review` (**AI**) | Server-sent events. Claude checks the expected results against the documented rules and adds scenarios. Ends with `done { findings, added }` |
| `DELETE /api/projects/:pid/tests/:key` | Deletes the suite |

## Chats

| Method and path | Description |
|---|---|
| `GET /api/projects/:pid/chats?q=` | Chats of a project, most recently active first. `q` searches titles and messages |
| `POST /api/projects/:pid/chats` | `{ title? }` creates a chat (`201`) |
| `GET /api/chats/:cid` | `{ chat, messages }` |
| `PATCH /api/chats/:cid` | `{ title }` |
| `DELETE /api/chats/:cid` | Deletes the chat and stops a running answer |
| `POST /api/chats/:cid/messages` (**AI**) | `{ content, context?: { file, selection: { start, end }, cursorLine }, replaceFrom? }` sends a message and streams the answer as server-sent events. `replaceFrom` edits an earlier user message: it and everything after it are replaced |
| `POST /api/chats/:cid/regenerate` (**AI**) | Streams a new answer to the last user message |
| `POST /api/chats/:cid/stop` | Stops the running answer: `{ stopped }` |
| `POST /api/messages/:mid/feedback` | `{ value: 1 \| -1 \| 0 }` |

Messages that start with `/` are commands (`/help`, `/explain`, `/edit`, `/tests`, `/impact`, `/refs`, `/layout`, `/check`, `/run`, `/find`). `GET /api/session` lists them with whether each needs Claude.

### Server-sent events

A streamed response is `text/event-stream`. Each event is `event: <name>` followed by `data: <json>`, and a comment line is sent every 15 seconds to keep proxies from closing the connection.

| Event | Data |
|---|---|
| `meta` | `{ chatId, userMessageId, title }`, sent first |
| `text` | `{ delta }`, a piece of the answer in Markdown |
| `thinking` | `{ delta }`, a summary of the model's reasoning (shown when the `showReasoning` setting is on) |
| `tool` | `{ id, name, status: "running" \| "done" \| "error", label }`: the assistant is reading files, finding symbols, running tests, and so on |
| `proposal` | `{ proposal: { id, file, summary, intent, validation, … } }`: a change waiting for review |
| `suite` | `{ key, unit, file }`: a test suite was generated |
| `notice` | `{ message }`, for example a retried connection or a fallback model taking over |
| `done` | `{ messageId, meta, text }`. `meta` includes `model`, `usage`, `tools`, `proposals` and `fallbackUsed` |
| `error` | `{ messageId, message, code }` |

Stopped answers end with `done` and `meta.stopped: true`. The partial text is kept.

## Proposals

| Method and path | Description |
|---|---|
| `GET /api/projects/:pid/proposals` | Proposals of a project, newest first |
| `GET /api/proposals/:id` | One proposal with `original`, `proposed`, `validation`, `status` (`pending`, `accepted`, `rejected`, or `superseded` when the assistant replaced it with a corrected proposal for the same file) and `stale`, which is true when the file changed after the proposal was made |
| `POST /api/proposals/:id/accept` | `{ content? }` writes the proposal, or the developer's edited version of it, to the file. Fails with `409` if the proposal is stale or was already decided |
| `POST /api/proposals/:id/reject` | Marks it rejected |

## Inline completion

| Method and path | Description |
|---|---|
| `POST /api/projects/:pid/ai/complete` (**AI**) | `{ path, line, col, content? }`. Returns `{ text, model }`, up to six lines to insert at the cursor. `503` when Claude is not connected |
