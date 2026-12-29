'use strict';
// The console path database: where each console type keeps its menu (its "UI
// folder"), and the files in that folder that mods change. convert uses it to
// check the paths an hmod installs to or bind-mounts over; console-base turns it
// into /usr/lib/console/paths, so packages can find the menu on any console.
//
// Where each entry comes from:
//   scan       listed by "cpkg-installer paths --scan" on that console
//              (scans/ui-<type>.txt → src/ui-scans.js)
//   survey     seen in the console surveys of 2026-12-15 (folders only a few
//              levels deep)
//   confirmed  checked by hand on a console
//   assumed    from hakchi's naming only; not seen on a console yet
// "cpkg-installer paths --scan" checks the database against a connected console.

const SCANS = require('./ui-scans');

// hakchi's console code ("$sftype-$sfregion") → the menu's folder.
// Note hakchi's code isn't always the folder's name: the Super Famicom is
// snes-jpn, but its menu is in /usr/share/ui/shvc. The SNES consoles also name
// their menu folder in /etc/clover/ui (etcCloverUi; the NES has no such file).
const UI_DIRS = {
  'nes-usa': { dir: '/usr/share/clover-ui', source: 'survey' },
  'nes-eur': { dir: '/usr/share/clover-ui', source: 'assumed' },
  'nes-jpn': { dir: '/usr/share/clover-ui', source: 'assumed' },
  'hvcj-jpn': { dir: '/usr/share/clover-ui', source: 'assumed' },
  'snes-usa': { dir: '/usr/share/ui/snes-usa', source: 'survey', etcCloverUi: true },
  'snes-eur': { dir: '/usr/share/ui/snes-eur', source: 'assumed', etcCloverUi: true },
  'snes-jpn': { dir: '/usr/share/ui/shvc', source: 'survey', etcCloverUi: true },
  // md-*: the Genesis / Mega Drive Mini's menu isn't a clover menu: no folder
  // (md-usa scanned: no menu folder, no /etc/clover/ui).
};
for (const [type, scan] of Object.entries(SCANS)) {
  if (UI_DIRS[type] && scan.dir === UI_DIRS[type].dir) UI_DIRS[type].source = 'scan';
}

// Folders whose contents differ between regions (languages, region scripts), so a
// scan of one region doesn't say what the others have.
const REGIONAL = ['resources/strings/', 'resources/scripts/env/'];

// Paths inside the menu's folder, by console family. A path ending in "/" is a
// folder. "closed" folders are ones whose whole contents are known, so anything
// else in them doesn't exist on that console.
const UI_FILES = {
  nes: { closed: [], entries: [] },
  snes: { closed: [], entries: [] },
};
// From scans: every path, and every folder is closed except the regional ones.
for (const [type, scan] of Object.entries(SCANS)) {
  const fam = require('./package').CONSOLE_TYPES[type];
  if (!UI_FILES[fam] || !scan.paths.length) continue;
  const all = new Set(scan.paths);
  const isDir = (p) => scan.paths.some((o) => o.startsWith(p + '/'));
  const seen = new Set(UI_FILES[fam].entries.map(([p]) => p));
  for (const p of all) {
    const e = isDir(p) ? `${p}/` : p;
    if (seen.has(e)) continue;
    seen.add(e);
    UI_FILES[fam].entries.push([e, `scan ${type}`]);
    if (e.endsWith('/') && !REGIONAL.includes(e) && !UI_FILES[fam].closed.includes(e)) UI_FILES[fam].closed.push(e);
  }
}
// Each scanned console on its own, where every folder's contents are known:
// regions differ in places (the Super Famicom's fonts are l.fnt, m.fnt, s.fnt;
// the US SNES's are l.font, m.font, s.font).
const UI_TYPE_FILES = {};
for (const [type, scan] of Object.entries(SCANS)) {
  if (!scan.paths.length) continue;
  const isDir = (p) => scan.paths.some((o) => o.startsWith(p + '/'));
  const entries = scan.paths.map((p) => [isDir(p) ? `${p}/` : p, `scan ${type}`]);
  UI_TYPE_FILES[type] = { entries, closed: entries.map(([e]) => e).filter((e) => e.endsWith('/')) };
}

// Seen elsewhere, for consoles not scanned yet.
for (const [fam, p, source] of [
  ['snes', 'resources/sprites/packed.png', 'confirmed snes-jpn'],
  ['snes', 'resources/layout/asset/sprite/wallpaper/', 'confirmed snes-jpn'],
  ['snes', 'resources/layout/asset/sprite/wallpaper/wall.png', 'confirmed snes-jpn'],
  ['snes', 'resources/strings/jpn_ja/strings.lng', 'survey snes-jpn'],
]) {
  if (!UI_FILES[fam].entries.some(([e]) => e === p)) UI_FILES[fam].entries.push([p, source]);
}

function familyOf(type) {
  return require('./package').CONSOLE_TYPES[type];
}

/** Console types whose menu folder is known, optionally of one family. */
function uiTypes(family) {
  return Object.keys(UI_DIRS).filter((t) => !family || familyOf(t) === family);
}

/** Console types whose menu is in this folder ("/usr/share/ui/shvc"). */
function typesForDir(dir) {
  const d = dir.replace(/\/+$/, '');
  return Object.keys(UI_DIRS).filter((t) => UI_DIRS[t].dir === d);
}

// The database as a tree, per family.
const trees = {};
function tree(family) {
  if (trees[family]) return trees[family];
  const root = { children: new Map(), dir: true, closed: false };
  const def = UI_FILES[family] || UI_TYPE_FILES[family];
  if (!def) return (trees[family] = root);
  for (const [p, source] of def.entries) {
    const isDir = p.endsWith('/');
    let node = root;
    for (const seg of p.replace(/\/$/, '').split('/')) {
      if (!node.children.has(seg)) node.children.set(seg, { children: new Map(), dir: false, closed: false, source: null });
      node = node.children.get(seg);
    }
    node.source = source;
    node.known = true;
    if (isDir) node.dir = true;
  }
  for (const c of def.closed) {
    let node = root;
    for (const seg of c.replace(/\/$/, '').split('/')) node = node && node.children.get(seg);
    if (node) node.closed = true;
  }
  return (trees[family] = root);
}

function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

// Folders: "sprites" for "sprite", one letter off ("layuot" for "layout").
// File names (last): only case, singular/plural, or another extension
// ("strings.lng" for "strings.json"); "pole05.png" is a new file, not "pole01.png".
function similar(a, b, last = false) {
  if (a === b) return false;
  if (a.toLowerCase() === b.toLowerCase()) return true;
  if (a + 's' === b || b + 's' === a) return true;
  if (last) {
    const stem = (n) => n.replace(/\.[^.]+$/, '');
    return a.includes('.') && b.includes('.') && stem(a) === stem(b);
  }
  return Math.min(a.length, b.length) >= 5 && lev(a, b) === 1;
}

function resolves(node, segs) {
  for (const s of segs) {
    if (!node.children.has(s)) return false;
    node = node.children.get(s);
  }
  return node.known;
}

/**
 * Check a path inside the menu folder ("resources/sprites/packed.png") for one
 * family. Returns { status, source?, fix?, where? }:
 *   known      in the database
 *   unchecked  inside a known folder whose contents aren't all known
 *   near       not there, but a near match is: fix is the corrected path
 *   missing    not on this console (its folder's whole contents are known)
 *   unknown    nothing in the database says either way
 */
function checkUiPath(family, sub) {
  const segs = sub.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  let node = tree(family);
  let openAbove = false;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (node.children.has(seg)) {
      if (node.dir && node.known && !node.closed) openAbove = true;
      node = node.children.get(seg);
      continue;
    }
    const rest = segs.slice(i + 1);
    for (const [name, child] of node.children) {
      if (similar(seg, name, !rest.length) && (resolves(child, rest) || (node.closed && !rest.length))) {
        return { status: 'near', fix: [...segs.slice(0, i), name, ...rest].join('/'), wrong: seg, right: name };
      }
    }
    if (node.closed) return { status: 'missing', where: segs.slice(0, i).join('/') + '/' };
    if (openAbove || (node.dir && node.known)) return { status: 'unchecked' };
    return { status: 'unknown' };
  }
  return node.known ? { status: 'known', source: node.source } : { status: 'unchecked' };
}

/** checkUiPath for one console type: its own scan if it has one, else its family. */
function checkUiPathFor(type, sub) {
  return UI_TYPE_FILES[type] ? checkUiPath(type, sub) : checkUiPath(familyOf(type), sub);
}

/** /usr/lib/console/paths, for console-base: sets CONSOLE_TYPE, CONSOLE_FAMILY and CONSOLE_UI. */
function pathsScript() {
  const byDir = new Map();
  for (const [t, u] of Object.entries(UI_DIRS)) byDir.set(u.dir, [...(byDir.get(u.dir) || []), t]);
  const { CONSOLE_TYPES } = require('./package');
  const fams = new Map();
  for (const [t, f] of Object.entries(CONSOLE_TYPES)) fams.set(f, [...(fams.get(f) || []), t]);
  return `#!/bin/sh
# Part of console-base: where things are on this console. Source it:
#   . /usr/lib/console/paths
# CONSOLE_TYPE    hakchi's console code (/etc/console/type), e.g. snes-jpn
# CONSOLE_FAMILY  nes, snes or md
# CONSOLE_UI      the menu's folder, e.g. /usr/share/ui/shvc (empty if the
#                 console's menu has no clover UI folder, like the Genesis Mini)
CONSOLE_TYPE="$(cat /etc/console/type 2>/dev/null)"
case "$CONSOLE_TYPE" in
${[...fams].map(([f, ts]) => `  ${ts.join('|')}) CONSOLE_FAMILY=${f} ;;`).join('\n')}
  *) CONSOLE_FAMILY= ;;
esac
case "$CONSOLE_TYPE" in
${[...byDir].map(([d, ts]) => `  ${ts.join('|')}) CONSOLE_UI=${d} ;;`).join('\n')}
  *) CONSOLE_UI= ;;
esac
# A console type this file doesn't know yet: the SNES consoles name their menu
# folder in /etc/clover/ui.
if [ -z "$CONSOLE_UI" ] && [ -s /etc/clover/ui ]; then
  CONSOLE_UI="/usr/share/ui/$(cat /etc/clover/ui)"
fi
`;
}

/** A readable listing of the database. */
function describe(type) {
  const lines = [];
  const types = type ? [type] : Object.keys(require('./package').CONSOLE_TYPES);
  lines.push('Menu folder by console type:');
  for (const t of types) {
    const u = UI_DIRS[t];
    lines.push(`  ${t.padEnd(9)} ${u ? `${u.dir.padEnd(24)} (${u.source})` : 'no clover menu folder'}`);
  }
  const fams = [...new Set(types.map(familyOf))].filter((f) => UI_FILES[f]);
  for (const f of fams) {
    lines.push('', `Known paths in the ${f} menu folder:`);
    for (const [p, s] of UI_FILES[f].entries) lines.push(`  ${p.padEnd(52)} ${s}${UI_FILES[f].closed.includes(p) ? ', whole contents known' : ''}`);
  }
  return lines.join('\n');
}

module.exports = { UI_DIRS, UI_FILES, UI_TYPE_FILES, checkUiPathFor, uiTypes, typesForDir, familyOf, checkUiPath, pathsScript, describe, similar };
