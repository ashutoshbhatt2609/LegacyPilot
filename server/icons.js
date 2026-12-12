// Icon set for the web UI, taken from lucide-static at startup. Only the
// inner SVG markup is kept; the client wraps it in its own <svg> element.
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './config.js';

const NAMES = [
  'panel-left-close', 'panel-left-open', 'square-pen', 'search', 'compass', 'folder', 'folder-open', 'file', 'file-code',
  'file-text', 'book-open', 'chevron-right', 'chevron-down', 'plus', 'upload', 'ellipsis', 'settings', 'circle-help', 'log-out',
  'log-in', 'message-square', 'message-square-text', 'trash-2', 'pencil', 'download', 'refresh-cw', 'x', 'save', 'play',
  'flask-conical', 'git-compare', 'shield-check', 'scan-search', 'list-tree', 'table', 'network', 'triangle-alert', 'circle-x',
  'info', 'lightbulb', 'check', 'circle-check', 'copy', 'thumbs-up', 'thumbs-down', 'volume-2', 'square', 'user', 'wrench',
  'arrow-up', 'at-sign', 'list-checks', 'terminal', 'sun', 'moon', 'monitor', 'loader-circle', 'folder-plus', 'file-plus', 'layers',
  'history', 'keyboard', 'lock', 'rotate-ccw', 'circle-alert', 'panel-bottom-open', 'panel-right-close', 'panel-right-open', 'hash',
  'braces', 'text-search', 'circle-dot', 'arrow-down',
];

function load(name) {
  const file = path.join(APP_ROOT, 'node_modules', 'lucide-static', 'icons', `${name}.svg`);
  const svg = fs.readFileSync(file, 'utf8');
  const inner = svg.replace(/<!--[\s\S]*?-->/g, '').replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  return inner.replace(/\s+/g, ' ').trim();
}

export const ICONS = Object.fromEntries(NAMES.map((n) => [n, load(n)]));
