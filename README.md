# LegacyPilot

LegacyPilot is a coding assistant for COBOL and FORTRAN codebases. It explains programs in business terms and makes changes from plain-language requests. Every change shows up as a diff with a validation report: syntax and column rules, a gfortran compile, results on generated boundary cases compared with the current code, and the programs affected. Nothing is written until the developer accepts the change.

It comes as a web IDE, a VS Code extension and a command-line tool (`legacypilot`) that share one engine. That engine includes a COBOL front end and runtime, FORTRAN analysis with gfortran, test generation and an AI assistant on Claude or Gemini. New languages plug in through a documented contract; a JCL plugin is included as a working example.

![LegacyPilot explaining a COBOL program, with the source, problems and assistant panels](docs/screenshots/01-explain-intcalc.png)

More screenshots: [impact analysis](docs/screenshots/02-impact-analysis.png), [generated regression tests](docs/screenshots/03-regression-tests.png), [project map](docs/screenshots/04-project-map.png).

- [What it covers](#what-it-covers)
- [Quick start](#quick-start)
- [The web IDE](#the-web-ide)
- [The command line](#the-command-line)
- [The VS Code extension](#the-vs-code-extension)
- [How a change is validated](#how-a-change-is-validated)
- [Architecture](#architecture)
- [Configuration](#configuration)
- [Deploying](#deploying)
- [External services](#external-services)
- [Security](#security)
- [Adding a language](#adding-a-language)
- [Development](#development)

## What it covers

| Need | How LegacyPilot handles it |
|---|---|
| Generate, explain, refactor and update code from natural language | The assistant reads the project with read-only tools and proposes edits with `propose_edit`. Answers cite `file:line` and link back into the editor. `/explain` falls back to static analysis when Claude is not connected. |
| Context across copybooks, data divisions and business logic | `COPY` resolution (including `REPLACING`), a cross-file symbol index, the call graph, byte-exact record layouts, the files each program opens, and impact analysis. The model gets a project map, the open file and selection, and tools for symbols, references, layouts, diagnostics, tests and program runs. |
| Inline edits as safe diffs | Proposals are stored, not applied. The developer reviews a side-by-side diff with the validation report and can edit it before accepting. A proposal goes stale if the file changed in the meantime. |
| Conversational exploration | Chats with history per project, slash commands (`/explain`, `/edit`, `/tests`, `/impact`, `/refs`, `/layout`, `/check`, `/run`, `/find`), search across chats, regenerate, stop and feedback. The CLI offers the same in `legacypilot chat`. |
| Test fixtures and validation suites | Boundary cases come from every comparison, condition name and PICTURE limit. Expected values come from running the current code on the built-in COBOL runtime or with gfortran. Optionally, Claude reviews the results against the documented rules and adds business scenarios. Suites can be exported as standalone COBOL or FORTRAN drivers and run in CI with JUnit output. |
| Modern developer experience | A web IDE (Monaco editor, project map, problems, outline, record layouts, tests, output), a VS Code extension (analysis in Problems, code lenses, AI edits in VS Code's diff view) and a CLI with formatted output, JSON for scripts, GitHub annotations and a `verify` gate for pull requests. |
| More languages | Languages are plugins with a documented contract ([docs/EXTENDING.md](docs/EXTENDING.md)). The JCL example links jobs to the COBOL and FORTRAN programs they run and runs whole jobs. |

## Quick start

You need Node.js 22.13 or later. gfortran is optional; without it, FORTRAN is still checked statically, but FORTRAN programs and suites cannot run.

```sh
npm ci
npm start
```

Open http://localhost:8080 and choose **Open the sample**: a retail banking batch with four COBOL programs, three copybooks, a data file, three FORTRAN sources and, with the JCL plugin, the month-end job.

To connect Claude, sign in on the same machine with `ant auth login` (a Claude Console account, no key to create), or set `ANTHROPIC_API_KEY`. Then restart. To use Google's Gemini API instead, set `GEMINI_API_KEY` (from Google AI Studio); with no Anthropic key set, LegacyPilot picks Gemini, or choose explicitly with `LP_AI_PROVIDER=gemini`. On Gemini's free tier, Google may use what you send to improve its products, which includes your source code; use a paid key for code that must stay private. Without credentials, everything except free-form questions and AI edits keeps working: analysis, explanations from static analysis, tests, runs and verification of your own changes.

To try the JCL plugin, copy `.env.example` to `.env` and uncomment `LP_PLUGINS=examples/plugins/jcl/plugin.js`.

## The web IDE

- **Editor**: COBOL and FORTRAN (fixed and free form) with syntax colouring, column rulers, hover, go to definition, references, completions and inline suggestions. Problems from the analysis and from gfortran are underlined and refresh on save.
- **Assistant panel**: chat about the open file or selection. Proposals arrive as cards with their validation result and open in a diff review.
- **Project map**: statistics, a dependency map (calls, copybooks, files, jobs) and every unit with its callers and callees.
- **Bottom panels**: problems across the project, outline, byte layouts of COBOL records, test suites, and program output with statement coverage.
- **Search palette** (`Ctrl P` for files, symbols and chats; type `>` for actions), keyboard shortcuts, light and dark themes, and settings for AI effort, inline suggestions, editor font size, word wrap and the minimap.
- **Account**: activity log and account deletion.

## The command line

The CLI works directly on a folder of sources, with no server or sign-in. Install it with `npm link` (or run `node bin/legacypilot.js`); `lp` is a short alias.

```sh
legacypilot info                                   # files, programs, suites, gfortran and Claude status
legacypilot check --format github                  # static analysis as GitHub annotations
legacypilot graph --format mermaid                 # call graph for documentation
legacypilot explain INTCALC.cbl --lines 40-58      # business-level explanation with file:line references
legacypilot impact ACCTREC.cpy                     # what a copybook change touches
legacypilot edit INTCALC.cbl "add a 0.0075 bonus tier for balances of 50,000.00 or more"
legacypilot verify cobol/src/INTCALC.cbl --base origin/main
legacypilot test gen --all && legacypilot test run --junit reports/legacy.xml
legacypilot run MTHEND.cbl                         # exit code = RETURN-CODE
legacypilot chat -f INTCALC.cbl                    # interactive session with change review
```

`legacypilot help <command>` documents every option. Results go to stdout and progress to stderr. Output is plain Markdown when piped, and `--json` gives machine-readable results. Exit codes: 0 means success, 1 means problems were found (errors, failing tests, a change that fails validation), 2 means a usage error.

Suites are saved in `<project>/.legacypilot/suite-*.json` in the same format the web IDE uses. Commit them, then gate pull requests with:

```sh
legacypilot check --format github
legacypilot test run --junit reports/legacy.xml
legacypilot verify cobol/src/INTCALC.cbl --base origin/main   # fails when a refactor changes results
```

## The VS Code extension

[vscode/](vscode/) brings the same engine into VS Code. It runs the CLI for every command, so it shares the project index, saved suites and AI setup with the web IDE and the CLI.

- COBOL and FORTRAN analysis in **Problems**, refreshed on save.
- Code lenses above each program: **Explain**, **Impact**, **Generate tests**, **Edit with AI**.
- **Edit with AI** opens the validated proposal in VS Code's diff view; Apply or Reject.
- **Verify My Change** checks your unsaved edit against the saved file, the same way `legacypilot verify` does.
- Syntax colouring for COBOL (sequence and indicator areas, PICTURE clauses, level numbers) and FORTRAN.

```sh
npm link                       # puts the legacypilot CLI on PATH for the extension
npm run vscode:package         # builds vscode/legacypilot-1.0.0.vsix
code --install-extension vscode/legacypilot-1.0.0.vsix
```

Or open `vscode/` in VS Code and press F5. Details: [vscode/README.md](vscode/README.md).

## How a change is validated

Every proposed change, whether from the assistant, `legacypilot edit` or the developer (Verify in the editor, `legacypilot verify`), goes through the same checks before anyone accepts it:

1. **Clean-up.** Tabs are expanded and code is kept out of the sequence and indicator areas. Lines are checked against column 72.
2. **Syntax and column rules.** The language's own analysis runs on the candidate. Only new problems count against it, and problems it fixes are reported.
3. **Compiler.** FORTRAN is compiled with gfortran (`-fsyntax-only`) together with the units it uses.
4. **Behaviour.** For every program or unit in the file, LegacyPilot generates boundary cases, runs them on the current code and on the candidate, and compares the results field by field. A copybook change re-runs the programs that copy it. A refactor must produce identical results; a behaviour change lists exactly which cases differ.
5. **Impact.** Callers, programs that copy a changed copybook, and jobs that run a changed program are listed.

The assistant sees this report too, and is instructed to revise its proposal when a refactor changes results.

## Architecture

```
bin/legacypilot.js        CLI entry: argument parsing, help, command dispatch
cli/                      CLI commands, terminal rendering (Markdown, tables, diffs), local folder mode
server/
  index.js                HTTP server entry
  app.js                  Express app: static assets, JSON API, server-sent events
  auth.js, security.js    Google OpenID Connect, sessions, CSRF, security headers, rate limits
  db.js                   SQLite (node:sqlite): users, sessions, projects, chats, proposals, audit log
  projects.js, workspace.js   per-user project folders, file index, models, graph, impact
  suites.js               saved test suites
  languages/              language registry and plugin loader
    cobol/                lexer, parser (COPY/REPLACING), analysis, decimal runtime, test generation
    fortran/              fixed and free form parser, analysis, gfortran checks, drivers, test generation
  ai/                     Claude provider, prompts, project context, read-only tools, edit validation
web/                      the web IDE (plain ES modules, Monaco, no build step)
vscode/                   VS Code extension (runs the CLI; no dependencies, no build step)
examples/plugins/jcl/     example language plugin
samples/bank-legacy/      sample project
test/                     API, sign-in, CLI, assistant and plugin tests (node --test)
```

Claude requests use `claude-opus-5-5` with adaptive thinking, an effort level you choose (low, medium or high), prompt caching, streamed tool input, and server-side fallbacks so that a declined request is retried by a fallback model. The assistant's tools are read-only; `propose_edit` only stores a proposal.

## Configuration

Configuration comes from environment variables. `.env` in the LegacyPilot folder is read at start-up, and real environment variables take precedence. [.env.example](.env.example) lists every variable with its default.

| Variable | Default | Purpose |
|---|---|---|
| `PORT`, `HOST` | `8080`, `127.0.0.1` locally | Where the server listens (`0.0.0.0` with Google sign-in) |
| `PUBLIC_URL` | `RENDER_EXTERNAL_URL` on Render, else `http://localhost:PORT` | The address people open. `https://` turns on Secure cookies and HSTS |
| `DATA_DIR` | `data` | SQLite database, project folders and the generated session secret |
| `TRUST_PROXY` | `false` | Set to `true` behind a reverse proxy that sets `X-Forwarded-For` |
| `AUTH_MODE` | `local`, or `google` when Google is configured | `local` is one user with no sign-in, for a single machine |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | | OAuth client of type Web application |
| `ALLOWED_EMAILS`, `ALLOWED_DOMAINS` | any verified account | Who may sign in (comma-separated) |
| `SESSION_SECRET`, `SESSION_TTL_HOURS` | generated, `168` | Session signing secret (32+ characters) and lifetime |
| `ANTHROPIC_API_KEY` | | Alternative to `ant auth login` |
| `LP_AI_PROVIDER` | `claude`, or `gemini` when only `GEMINI_API_KEY` is set | Which AI service answers |
| `GEMINI_API_KEY` | | Gemini API key (Google AI Studio) |
| `LP_AI` | `on` | `off` disables every AI call |
| `LP_MODEL` | `claude-opus-5-5` / `gemini-4-hydrogen` | Model for the assistant |
| `LP_COMPLETION_MODEL` | `LP_MODEL` / `gemini-3.5-flash-lite` | Model for inline suggestions |
| `LP_FAST_MODEL` | `LP_MODEL` / `gemini-3.5-flash-lite` | Model for the one-line definitions shown on hover |
| `LP_EFFORT` | `medium` / `low` on Gemini | Reasoning level when a user has not picked one in Settings; low answers fastest |
| `LP_FALLBACKS` | `true` | Server-side fallbacks (Claude only) |
| `LP_MAX_TOKENS` | `64000` / `32000` | Output limit per request |
| `ALLOW_NATIVE_EXEC` | `true` locally, `false` with Google | Allow gfortran builds and runs on the server |
| `GFORTRAN_PATH` | found on `PATH` | Full path to gfortran |
| `LP_PLUGINS` | | Extra language plugins (paths or package names) |
| `RATE_AI_PER_MIN`, `RATE_API_PER_MIN`, `RATE_AUTH_PER_MIN` | `20`, `600`, `30` | Per-user rate limits |
| `RATE_DEFINE_PER_MIN` | `60` | Per-user limit for hover definitions (cached answers still count) |
| `MAX_PROJECTS_PER_USER` | `20` | Project quota |

## Deploying

### Docker

```sh
docker compose up -d --build
```

The image is based on `node:22-bookworm-slim` and includes gfortran. It runs as an unprivileged user, keeps data in the `/data` volume and has a health check on `/healthz`. The compose file maps the port to `127.0.0.1` only, mounts the root filesystem read-only, drops all Linux capabilities and sets `no-new-privileges`.

### Public demo on Render

`render.yaml` deploys a shared demo workspace with no sign-in: on render.com choose **New → Blueprint**, pick this repository, and paste your `GEMINI_API_KEY` when asked. The public address is taken from Render automatically. Native execution is off, so COBOL runs on the built-in runtime and FORTRAN is checked statically. Anyone with the link uses the same workspace and your AI key, so share the link only with the people evaluating it, and use Google sign-in for anything else.

### Team server with Google sign-in

1. In Google Cloud Console, create an OAuth client ID of type **Web application** with the redirect URI `https://legacypilot.example.com/auth/google/callback`.
2. Set `PUBLIC_URL=https://legacypilot.example.com`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `ALLOWED_DOMAINS` (or `ALLOWED_EMAILS`) in `.env`.
3. Put a TLS-terminating reverse proxy in front of port 8080 and set `TRUST_PROXY=true`. Turn off response buffering for `/api/chats/` so answers stream: in nginx, `proxy_buffering off`. LegacyPilot also sends `X-Accel-Buffering: no`.
4. Keep `ALLOW_NATIVE_EXEC=false` unless every allowed user is trusted to run code on the server, because test runs compile and execute FORTRAN.
5. Provide Claude credentials for the server: `ANTHROPIC_API_KEY`, or `ant auth login` as the service user.

## External services

LegacyPilot calls two outside services, and only for the features that need them. There is no telemetry, and the editor, fonts and icons are served from the server itself.

| Service | Endpoints | When | What is sent |
|---|---|---|---|
| Anthropic Messages API | `https://api.anthropic.com/v1/messages` (streaming) | Assistant answers, AI edits, inline suggestions, suite reviews | Your messages, a map of the project, the open file and selection, and the file contents and analysis results the model asks for through its tools |
| Gemini API (only with `LP_AI_PROVIDER=gemini`) | `https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent` | The same features as Claude | The same content as for Claude. On the free tier Google may use it to improve its products |
| Google OAuth 2.0 / OpenID Connect | `https://accounts.google.com/o/oauth2/v2/auth`, `https://oauth2.googleapis.com/token`, `https://www.googleapis.com/oauth2/v3/certs` | Sign-in, only with `AUTH_MODE=google` | The authorization code, PKCE verifier and client credentials. The `openid email profile` scope returns your name, email and picture |

The HTTP API that the web IDE uses is documented in [docs/API.md](docs/API.md).

## Security

- Google sign-in uses the authorization code flow with PKCE, state and nonce. The ID token is verified against Google's keys (issuer, audience, expiry), and the email must be verified and on the allowlist.
- Sessions are random 256-bit tokens in HttpOnly, SameSite=Lax cookies (Secure on https). Only their SHA-256 hashes are stored.
- State-changing requests need the session's CSRF token and the server's own origin. Local mode also checks the Host header against DNS rebinding.
- The server sends a strict Content Security Policy (no inline or third-party scripts) and HSTS on https, and denies framing.
- Project paths are normalised and confined to the project folder. Symbolic links are ignored, and file and project sizes are capped.
- Compilers run without a shell, with a minimal environment (no API keys or secrets), a timeout, an output cap and a temporary directory.
- Claude's tools are read-only. Changes are only proposals until a person accepts them, and every acceptance is recorded in the audit log.

[docs/SECURITY.md](docs/SECURITY.md) has the full list and the deployment checklist.

## Adding a language

A language is an object that implements the contract in [docs/EXTENDING.md](docs/EXTENDING.md): analysis, editor services, facts for the assistant, test generation, behaviour comparison and running. Register it with `registerLanguage()` or list its module in `LP_PLUGINS`. The editor, assistant, validation pipeline, test panel and CLI pick it up without changes. [examples/plugins/jcl/plugin.js](examples/plugins/jcl/plugin.js) is a complete example.

## Development

```sh
npm run dev        # server with --watch
npm test           # API, sign-in, CLI, assistant and plugin tests
npm run lp -- help # the CLI from the source tree
npm run test:vscode # the VS Code extension inside an isolated VS Code, against the mock API
```

The tests start the app on a free port with a throw-away data folder and use the sample project. They need no credentials and make no outside calls: the assistant tests talk to a local stand-in for the Claude API ([test/mock-claude.js](test/mock-claude.js)), and the sign-in tests answer Google's token and key endpoints in process ([test/auth.test.js](test/auth.test.js)). CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs the tests, checks and suites on the sample (with the JCL plugin), and builds and smoke-tests the Docker image.
