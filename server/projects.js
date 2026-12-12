// Per-user projects: each project is a directory under
// DATA_DIR/workspaces/<user>/<project>, loaded into a Workspace on demand.
import fs from 'node:fs/promises';
import path from 'node:path';
import { Workspace, safeRel, isTextLike, LIMITS } from './workspace.js';
import { APP_ROOT } from './config.js';

export const SAMPLE_DIR = path.join(APP_ROOT, 'samples', 'bank-legacy');

export class ProjectManager {
  constructor({ config, db }) {
    this.config = config;
    this.db = db;
    this.cache = new Map(); // projectId -> { ws, used }
    this.maxLoaded = 24;
  }

  dirOf(userId, projectId) {
    if (!/^usr_[A-Za-z0-9_-]+$/.test(userId) || !/^prj_[A-Za-z0-9_-]+$/.test(projectId)) throw new Error('Invalid id');
    return path.join(this.config.dataDir, 'workspaces', userId, projectId);
  }

  async create(userId, name, { source = 'empty', files = null } = {}) {
    if (this.db.listProjects(userId).length >= this.config.maxProjectsPerUser) { const e = new Error(`Project limit (${this.config.maxProjectsPerUser}) reached`); e.status = 400; throw e; }
    const clean = String(name || '').trim().slice(0, 80) || 'Untitled project';
    const p = this.db.createProject(userId, clean, source);
    const dir = this.dirOf(userId, p.id);
    await fs.mkdir(dir, { recursive: true });
    try {
      if (source === 'sample') await copyDir(SAMPLE_DIR, dir);
      if (files) await this.importInto(dir, files);
    } catch (e) {
      await fs.rm(dir, { recursive: true, force: true });
      this.db.deleteProject(userId, p.id);
      throw e;
    }
    this.db.audit(userId, p.id, 'project_create', { source, name: clean });
    return p;
  }

  async importInto(dir, files) {
    if (!Array.isArray(files) || !files.length) { const e = new Error('No files to import'); e.status = 400; throw e; }
    if (files.length > LIMITS.maxFiles) { const e = new Error(`At most ${LIMITS.maxFiles} files can be imported`); e.status = 400; throw e; }
    let total = 0;
    const accepted = [];
    for (const f of files) {
      if (!f || typeof f.path !== 'string' || typeof f.text !== 'string') continue;
      let rel;
      try { rel = safeRel(f.path.split('/').filter((s) => !s.startsWith('.')).join('/')); } catch { continue; }
      if (!isTextLike(rel)) continue;
      const bytes = Buffer.byteLength(f.text, 'latin1');
      if (bytes > LIMITS.maxFileBytes) continue;
      total += bytes;
      if (total > LIMITS.maxProjectBytes) { const e = new Error('Import exceeds the project size limit'); e.status = 400; throw e; }
      accepted.push({ rel, text: f.text });
    }
    if (!accepted.length) { const e = new Error('None of the files are supported source or data files'); e.status = 400; throw e; }
    // strip a common top-level folder (uploading a folder sends "folder/...")
    const tops = new Set(accepted.map((a) => a.rel.split('/')[0]));
    const strip = tops.size === 1 && accepted.every((a) => a.rel.includes('/'));
    for (const a of accepted) {
      const rel = strip ? a.rel.split('/').slice(1).join('/') : a.rel;
      const full = path.join(dir, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, a.text, 'latin1');
    }
    return accepted.length;
  }

  async workspace(userId, projectId) {
    const p = this.db.getProject(userId, projectId);
    if (!p) { const e = new Error('Project not found'); e.status = 404; throw e; }
    const hit = this.cache.get(projectId);
    if (hit) { hit.used = Date.now(); return { project: p, ws: hit.ws }; }
    const dir = this.dirOf(userId, projectId);
    await fs.mkdir(dir, { recursive: true });
    const ws = await new Workspace(dir, { compilerChecks: this.config.allowNativeExec }).load();
    this.cache.set(projectId, { ws, used: Date.now() });
    if (this.cache.size > this.maxLoaded) {
      const oldest = [...this.cache.entries()].sort((a, b) => a[1].used - b[1].used)[0];
      this.cache.delete(oldest[0]);
    }
    return { project: p, ws };
  }

  async remove(userId, projectId) {
    const p = this.db.getProject(userId, projectId);
    if (!p) { const e = new Error('Project not found'); e.status = 404; throw e; }
    this.cache.delete(projectId);
    await fs.rm(this.dirOf(userId, projectId), { recursive: true, force: true });
    this.db.deleteProject(userId, projectId);
    this.db.audit(userId, projectId, 'project_delete', { name: p.name });
  }

  async removeUserData(userId) {
    for (const p of this.db.listProjects(userId)) this.cache.delete(p.id);
    await fs.rm(path.join(this.config.dataDir, 'workspaces', userId), { recursive: true, force: true });
  }

  /** Hidden per-project state (test suites) lives in .legacypilot/ inside the project. */
  async readState(userId, projectId, name) {
    const f = path.join(this.dirOf(userId, projectId), '.legacypilot', name);
    try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch { return null; }
  }
  async writeState(userId, projectId, name, data) {
    const dir = path.join(this.dirOf(userId, projectId), '.legacypilot');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, name), JSON.stringify(data, null, 1));
  }
  async listState(userId, projectId, prefix) {
    const dir = path.join(this.dirOf(userId, projectId), '.legacypilot');
    try { return (await fs.readdir(dir)).filter((f) => f.startsWith(prefix)); } catch { return []; }
  }
  async removeState(userId, projectId, name) {
    await fs.rm(path.join(this.dirOf(userId, projectId), '.legacypilot', name), { force: true });
  }
}

async function copyDir(from, to) {
  await fs.mkdir(to, { recursive: true });
  for (const e of await fs.readdir(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) await copyDir(a, b);
    else if (e.isFile()) await fs.copyFile(a, b);
  }
}
