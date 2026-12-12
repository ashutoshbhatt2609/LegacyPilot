# Adding a language

Every language in LegacyPilot is a plugin: a plain object that the registry in `server/languages/index.js` knows how to call. COBOL and FORTRAN are the two built-in plugins. A new language implements the same contract, and the editor, assistant, validation pipeline, test panel, project map and CLI all use it without changes.

[examples/plugins/jcl/plugin.js](../examples/plugins/jcl/plugin.js) is a complete plugin, about 700 lines, covering parsing, diagnostics, editor services, cross-language links, offline explanations, test suites, behaviour comparison and running. This guide refers to it throughout.

## Registering a plugin

There are two ways to register a plugin.

**From configuration.** List the module in `LP_PLUGINS`, separated by commas. A path is resolved against the working directory, then against the LegacyPilot folder; anything else is imported as a package name. The module's default export, or a named export `plugin`, is registered at start-up by both the server and the CLI.

```sh
LP_PLUGINS=examples/plugins/jcl/plugin.js npm start
LP_PLUGINS=examples/plugins/jcl/plugin.js,legacypilot-plugin-pli legacypilot check
```

**From code.**

```js
import { registerLanguage } from './server/languages/index.js';
import myLanguage from './my-language.js';
registerLanguage(myLanguage);
```

`registerLanguage` rejects a plugin with a clear message when a required member is missing or is not a function, when the id is not lowercase, or when the id or an extension is already taken. A claimed extension stops being treated as a data file; the JCL plugin takes over `.jcl` this way. If `LP_PLUGINS` cannot be loaded, the server refuses to start and the CLI exits with code 2.

`legacypilot languages` and `GET /api/languages` show what is registered.

## The contract

`ws` is the project's `Workspace` (see [Workspace helpers](#workspace-helpers)), `rel` a project-relative path, and lines and columns are 1-based. Members marked async may return a promise.

### Identity and editor

| Member | Type | Purpose |
|---|---|---|
| `id` | string | Lowercase id, for example `jcl` |
| `name` | string | Display name, for example `JCL` |
| `extensions` | string[] | File extensions with the dot, for example `['.jcl']` |
| `grammar` | object | A [Monaco Monarch](https://microsoft.github.io/monaco-editor/monarch.html) tokenizer, sent to the browser as JSON, so regular expressions are strings. Use the theme's tokens: `comment`, `keyword`, `type`, `string`, `number`, `number.label`, `constant`, `operator`, `delimiter`, `identifier` |
| `comment` | string | Line comment prefix, shown in documentation |
| `editor` | object, optional | `{ wordPattern, lineComment, rulers }`: the word regex (a string), the comment toggled by `Ctrl /`, and column rulers |
| `variants` | array, optional | Dialects with their own grammar and extensions (FORTRAN free form is one): `[{ id, extensions, grammar, comment, editor }]` |
| `promptGuide` | string | Rules the assistant must follow when it writes this language: columns, continuation, naming, idioms. It goes into the system prompt |

### Analysis

| Member | Returns | Purpose |
|---|---|---|
| `kindOf(rel)` | string | Kind shown in the file list, such as `program`, `copybook` or `job` |
| `analyze(ws, rel, text?)` | model | Parses the file, or `text` when given (candidate versions are analysed this way). The workspace caches the model until a file changes. The model must include `provides: [{ name, kind, line }]` (what the file defines, which feeds the symbol index, search and `programs` lookups) and `deps: { includes: [rel], calls: [name] }` |
| `diagnostics(ws, rel)` async | diagnostic[] | `{ severity, code, message, line, col, endCol, file?, source? }`. `severity` is `error`, `warning`, `info` or `hint`. `code` is a stable identifier, because the validation pipeline compares diagnostics by code and message to find the ones a change introduces |
| `validateText(ws, rel, text)` async | diagnostic[] | The same checks on candidate text that is not saved yet |
| `facts(ws, rel, range?)` | object | Structured facts for the assistant and for offline explanations: units, interfaces, callers, files, and so on. Keep them compact, because they go into prompts |

### Editor services

| Member | Returns |
|---|---|
| `hover(ws, rel, line, col)` | Markdown string or `null` |
| `definition(ws, rel, line, col)` | `[{ file, line, col }]` |
| `references(ws, rel, line, col)` | `[{ file, line, col, endCol }]` |
| `completions(ws, rel, line, col, prefix)` | `[{ label, kind, detail }]`, where `kind` is `keyword`, `field`, `variable`, `function`, `module`, `struct` or `enum` |
| `outline(ws, rel)` | `[{ kind, name, line, detail, children }]` |

### Tests, behaviour and running

| Member | Returns | Purpose |
|---|---|---|
| `testTargets(ws, rel)` | `[{ unit, kind, callable, mode?, reason }]` | Units that can get a suite. `reason` is shown when `callable` is false |
| `generateTests(ws, rel, unit, { maxCases })` async | suite | `{ version: 1, language, target: { file, unit }, mode, createdAt, inputs, outputs, cases: [{ id, title, rationale, inputs, expected }] }`. Expected results are what the current code produces. Throw an `Error` with a readable message when the unit cannot be tested |
| `runTests(ws, suite, { overrides? })` async | result | `{ passed, failed, total, cases: [{ id, title, ok, diffs: [{ field, expected, actual }], actual }] }`, or `{ error }`. `overrides` is a `Map` from `rel` to candidate text |
| `equivalence(ws, rel, candidateText)` async | comparison | `{ scope, equivalent: true \| false \| null, total, mismatches: [{ id, title, program, inputs?, diffs }], error? }`. Runs the current and the candidate version on the same cases. Use `equivalent: null` with `error` when behaviour cannot be compared, for example when a compiler is missing |
| `runProgram(ws, rel)` async | run | `{ status: 'ok' \| 'error', error, stdout, stderr?, returnCode, ms, engine, files?, coverage? }`. Return `{ error }` with no `status` when the file cannot be run at all |

### Optional hooks

| Member | Purpose |
|---|---|
| `graph(ws, rel, model, { node, edge })` | Adds nodes and edges to the project map. `node(id, { label, kind, language, file })` returns the id; `edge({ from, to, kind })`. Ids may point at other languages' nodes: `cobol:<PROGRAM-ID>`, `f:<UNIT>` for FORTRAN, `copy:<NAME>` for copybooks. The JCL plugin uses this for `job runs program` edges |
| `impact(ws, rel)` | `{ direct, transitive }` for a change to a file of this language |
| `dependents(ws, rel)` | Files of this language that depend on `rel`, which can be in any language. Impact analysis calls it for every change. The JCL plugin returns the jobs that run a program defined in `rel`, so changing `INTCALC.cbl` lists `jcl/MTHEND.jcl` through its caller `MTHEND` |
| `explainOffline(ws, rel, facts, range, diags)` | Markdown for `/explain` when Claude is not connected. Without it, the facts are listed as a summary |
| `layouts(ws, rel)` | Record layouts for the Layout panel. Defaults to `[]` |
| `renderDriver(ws, suite)` | `{ name, text }`: a standalone test driver for a suite. Defaults to `null` (not available) |
| `runCustomCases(ws, suite, cases)` async | Runs extra cases, such as scenarios proposed by Claude during a suite review, and returns them with their expected results |
| `normalizeEdit(text, rel, original)` | Deterministic clean-up of model edits (tabs, reserved columns): `{ text, notes }` |

## Workspace helpers

A plugin can use these methods of `ws`:

| Method | Returns |
|---|---|
| `read(rel)`, `has(rel)`, `files` (a `Map`) | File text and existence |
| `model(rel)` | The cached model of any source file, in any language |
| `filesOf(languageId)` | Paths of the files of one language |
| `symbols()` | Everything every file `provides`: `[{ name, kind, file, line, language }]` |
| `programFile(name)`, `programModel(name)` | COBOL program lookups |
| `fortranUnits()`, `fortranProcedures()` | FORTRAN unit lookups |
| `readData(assign)` | A data file by the name a program assigns |
| `version` | Increases whenever a file changes, which is useful as a cache key |

Plugins can also import the registry (`languageFor`, `languageById`) to call another language. The JCL runner runs each step with `languageFor(file).runProgram(ws, file)`, so COBOL steps run on the COBOL runtime and FORTRAN steps with gfortran.

## Walkthrough: the JCL plugin

The JCL plugin shows what a plugin can add on top of the built-in languages:

- **Parsing**: JOB, EXEC and DD statements, `//*` comments, continuation lines (an operand field ending with a comma, resumed in columns 4-16), in-stream data (`DD *` and `DD DATA` with `DLM=`) and parameters such as `COND=((4,LT),EVEN)`.
- **Diagnostics**: column 72, names, unknown operations, a missing or unexpected continuation, a DD before the first EXEC, duplicate step names, invalid `COND` tests and references to steps that run later, and datasets without `DISP`.
- **Cross-language checks**: a step that runs a COBOL program must have a DD statement for every file the program opens (`SELECT ACCT-IN ASSIGN TO 'ACCTIN.DAT'` needs `//ACCTIN DD`). Programs that are neither in the project nor a known system utility get a note.
- **Editor**: hovering `PGM=MTHEND` shows the COBOL program, what it calls and which files it opens. Go to definition jumps to the program, and from a DD name to the `SELECT` that opens it. Hovering a DD explains its disposition in plain words.
- **Project map**: each job gets a node with `runs` edges to its programs, which link into the COBOL and FORTRAN graph.
- **Running**: `legacypilot run MTHENDJ` runs the job's steps in order and applies `COND` and abend rules the way z/OS does. It prints a job log with each step's return code and output.
- **Tests and verification**: a job suite is a golden master of the job log. `legacypilot verify jcl/MTHEND.jcl changed.jcl` re-runs the job with the candidate JCL, so a `COND` change that skips a step is reported as a behaviour change.

Try it on the sample:

```sh
export LP_PLUGINS=examples/plugins/jcl/plugin.js
legacypilot languages
legacypilot -C samples/bank-legacy graph
legacypilot -C samples/bank-legacy run MTHENDJ
legacypilot -C samples/bank-legacy explain jcl/MTHEND.jcl
legacypilot -C samples/bank-legacy impact INTCALC.cbl
```

## Testing a plugin

`test/plugins.test.js` is a template. It loads the plugin with `loadPlugins`, opens a copy of the sample project in a `Workspace`, and checks the registry rules, diagnostics, editor services, the project map, impact, runs, suites and behaviour comparison with `validateCandidate`. Each test file runs in its own process, so registering a plugin does not affect other tests.

```sh
node --test test/plugins.test.js
```

## Checklist

- `analyze` is pure and fast. It runs again after every file change and on every candidate text, so it should not read other files or call `ws.symbols()` (which calls `analyze` for every file).
- Diagnostic codes are stable and messages say how to fix the problem.
- `promptGuide` states the layout rules the assistant tends to get wrong.
- `generateTests` produces deterministic output, with no timings or dates, so suites stay green on unchanged code.
- `runProgram` and test runs never shell out with user text. Use `run()` from `server/languages/toolchain.js`, which uses no shell, a minimal environment, a timeout and an output cap, and respect `nativeExecAllowed()`.
