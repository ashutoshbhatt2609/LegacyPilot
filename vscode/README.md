# LegacyPilot for VS Code

LegacyPilot inside VS Code: COBOL and FORTRAN analysis in **Problems**, explanations, impact analysis, AI edits reviewed in VS Code's **diff view** with a validation report, generated regression tests, and a check that your own change keeps behaviour.

The extension runs the `legacypilot` CLI for every command, so the editor, the CLI and the web IDE share one engine, one project index (`.legacypilot/`) and one AI setup (Gemini or Claude).

## Commands

Open the Command Palette and type **LegacyPilot**. The first four are also code lenses above each program, and in the editor's right-click menu.

| Command | What it does |
|---|---|
| Explain File or Selection (`Ctrl+Alt+E`) | Business rules, interface, callers, with file:line references. Uses the AI when connected, the built-in analysis otherwise. |
| Show Impact of Changing This File | Programs affected directly and through callers and copybooks. |
| Generate Regression Tests | Boundary cases from every comparison, condition name and PICTURE limit; expected values from the current code. |
| Edit with AI (`Ctrl+Alt+I`) | Describe a change. The AI proposes it, LegacyPilot validates it (syntax, columns, compiler, same results on generated cases, impact), and it opens as a diff. Apply or Reject. Nothing is written without your choice. |
| Verify My Change | Checks your unsaved edit against the saved file (or a saved file against the last git commit): syntax, compiler, results on generated cases, impact. |
| Run Regression Tests | Runs the saved suites. |
| Ask About the Codebase | A question about the whole project, answered in the results panel. |
| Check Project | Re-runs the analysis (also runs on every save). |

The status bar shows whether the AI is connected.

## Setup

1. Node.js 22.13 or later.
2. The CLI: in a LegacyPilot checkout run `npm install` and `npm link` (or `npm install -g .`). The extension finds it on PATH. You can also point `legacypilot.cliPath` at `bin/legacypilot.js`.
3. AI (optional): put `GEMINI_API_KEY=...` (with `LP_AI_PROVIDER=gemini`) or `ANTHROPIC_API_KEY=...` in the checkout's `.env`. Analysis, tests and verification work without it.
4. Install: `code --install-extension legacypilot-1.0.0.vsix`, then open the folder that holds your COBOL/FORTRAN sources.

To try it from source, open the `vscode/` folder in VS Code and press F5.

## Settings

| Setting | Default | |
|---|---|---|
| `legacypilot.cliPath` | empty | Path to `bin/legacypilot.js`. Empty: the checkout the extension was loaded from, else a global install. |
| `legacypilot.nodePath` | `node` | Node used to run the CLI. |
| `legacypilot.checkOnSave` | `true` | Re-run the analysis on save. |

## Security

The CLI is started with Node directly, never through a shell, so instructions are passed as plain arguments. API keys stay in the CLI's environment and are never stored by the extension. The results panel renders Markdown with scripts disabled and a strict content security policy.
