// Language registry. COBOL and FORTRAN are built in; more languages are
// plugins that implement the contract in docs/EXTENDING.md, registered with
// registerLanguage() or listed in LP_PLUGINS (comma-separated module paths
// or package names).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import cobol from './cobol/plugin.js';
import fortran from './fortran/plugin.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const DATA_EXTENSIONS = ['.dat', '.txt', '.csv', '.jcl', '.json', '.md', '.ps', '.inp', '.out'];

const REQUIRED = ['id', 'name', 'extensions', 'grammar', 'comment', 'promptGuide', 'kindOf', 'analyze', 'diagnostics', 'validateText',
  'hover', 'definition', 'references', 'completions', 'outline', 'facts', 'testTargets', 'generateTests', 'runTests', 'equivalence', 'runProgram'];
const FUNCTIONS = REQUIRED.filter((k) => !['id', 'name', 'extensions', 'grammar', 'comment', 'promptGuide'].includes(k));

const plugins = [];
const byExt = new Map();

/** Adds a language plugin. Throws when a required member is missing or an extension is already taken. */
export function registerLanguage(p) {
  const missing = REQUIRED.filter((k) => p?.[k] === undefined);
  if (missing.length) throw new Error(`Language plugin ${p?.id || '(unnamed)'} is missing: ${missing.join(', ')}`);
  const notFunctions = FUNCTIONS.filter((k) => typeof p[k] !== 'function');
  if (notFunctions.length) throw new Error(`Language plugin ${p.id}: these members must be functions: ${notFunctions.join(', ')}`);
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(p.id)) throw new Error(`Language id "${p.id}" must be lowercase letters, digits or dashes`);
  if (plugins.some((x) => x.id === p.id)) throw new Error(`Language "${p.id}" is already registered`);
  if (!Array.isArray(p.extensions) || !p.extensions.length || p.extensions.some((e) => !/^\.[a-z0-9]+$/i.test(e))) throw new Error(`Language plugin ${p.id}: extensions must look like [".ext"]`);
  const exts = p.extensions.map((e) => e.toLowerCase());
  for (const e of exts) if (byExt.has(e)) throw new Error(`Extension ${e} already belongs to ${byExt.get(e).name}`);
  // optional members the server calls without checking
  p.layouts ??= () => [];
  p.renderDriver ??= () => null;
  plugins.push(p);
  for (const e of exts) {
    byExt.set(e, p);
    const i = DATA_EXTENSIONS.indexOf(e);
    if (i >= 0) DATA_EXTENSIONS.splice(i, 1); // a language now owns this extension
  }
  return p;
}

/** A path relative to the working directory, then to the LegacyPilot folder; anything else is a package name. */
function resolvePlugin(spec, base) {
  if (!/^(\.{1,2}[\\/]|[\\/]|[A-Za-z]:)|\.m?js$/.test(spec)) return spec;
  for (const dir of [base, APP_ROOT]) {
    const file = path.resolve(dir, spec);
    if (fs.existsSync(file)) return pathToFileURL(file).href;
  }
  throw new Error(`Language plugin not found: ${spec}`);
}

/** Loads plugin modules (default export = plugin object) listed in LP_PLUGINS. */
export async function loadPlugins(list = process.env.LP_PLUGINS, base = process.cwd()) {
  const loaded = [];
  for (const spec of String(list || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const mod = await import(resolvePlugin(spec, base));
    const p = mod.default || mod.plugin;
    if (!plugins.includes(p)) loaded.push(registerLanguage(p));
  }
  return loaded;
}

registerLanguage(cobol);
registerLanguage(fortran);

export function languageFor(file) {
  const m = String(file).toLowerCase().match(/\.[a-z0-9]+$/);
  return m ? byExt.get(m[0]) || null : null;
}

export function languageById(id) {
  return plugins.find((p) => p.id === id) || null;
}

/** Every registered plugin object, built-in languages first. */
export function allLanguages() {
  return [...plugins];
}

export function listLanguages() {
  return plugins.map((p) => ({ id: p.id, name: p.name, extensions: p.extensions, grammar: p.grammar, comment: p.comment, editor: p.editor || null, variants: p.variants || [], builtIn: p === cobol || p === fortran }));
}
