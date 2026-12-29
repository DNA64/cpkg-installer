'use strict';
// Convert a Hakchi2 CE .hmod into a package folder (and .cpkg files), following
// the package format spec's "Moving hmods to this format" table. Anything that
// can't be converted safely is left for the author, with a REVIEW line saying why.

const fs = require('fs');
const path = require('path');
const { untar, gunzip } = require('./archive');
const P = require('./package');
const PATHS = require('./paths');

// Hakchi2 CE's front matter parser (hakchi_gui/Hmod/Readme.cs).
function parseReadme(text) {
  const m = String(text).match(/^(?:-{3,}[\r\n]+([\s\S]*?)[\r\n]*-{3,})?[\r\n\t\s]*([\s\S]*?)[\r\n\t\s]*$/);
  const front = {};
  for (const line of (m && m[1] ? m[1] : '').split(/\r?\n/)) {
    const f = line.match(/^[\s\t]*([^:]+?)[\s\t]*:[\s\t]*(.*?)[\s\t]*$/);
    if (f && !(f[1] in front)) front[f[1]] = f[2];
  }
  return { front, body: m ? m[2] : String(text) };
}

const CATEGORIES = [
  [/^system/i, 'system'], [/theme|skin|font|music|sound|boot ?logo|splash/i, 'themes'],
  [/core/i, 'cores'], [/emulat|retroarch/i, 'emulators'], [/\bui\b|user interface|interface|menu|front ?end/i, 'ui'],
  [/tool|utilit|wifi|network|bluetooth/i, 'tools'], [/game|port/i, 'games'],
];

// Paths that tell which console an hmod is for.
// (Menu folders are checked against the console path database instead.)
const CONSOLE_HINTS = [[/^usr\/game\/|m2engage/, 'md']];

// Paths hakchi bind-mounts or keeps on tmpfs: a package can't own them.
const REFUSED = [
  [/^usr\/share\/games(\/|$)/, 'the games folder is bind-mounted by hakchi'],
  [/^etc\/init\.d\/S90usb-gadget$/, 'hakchi bind-mounts its own usb-gadget script'],
  [/^(tmp|run|media|dev|proc|sys|newroot)(\/|$)/, 'not kept, or not part of the system'],
  [/^var\/(?!lib(\/|$))/, '/var outside /var/lib is lost at every restart'],
  [/^var\/lib\/hakchi\/rootfs\//, 'hmods must not include hakchi\'s own rootfs prefix'],
];

// Files that other mods (or hakchi's font fix) often bind-mount over: allowed, but noted.
const COVERED = /^usr\/share\/(ui\/[^/]+|clover-ui)\/.*(^|\/)(strings\.[a-z]+|title\.font|packed\.png|wall\.png)$/;

const EXEC_DIRS = /^(bin|sbin|usr\/bin|usr\/sbin|etc\/init\.d)\/[^/]+$/;

// A simple hmod install script: copies the hmod's own files into place, sets
// hakchi settings, deletes old files and returns. Anything else: not understood.
function readInstall(text) {
  text = String(text);
  const plan = { understood: true, copies: [], cfg: [], unsets: [], removes: [], mkdirs: [], drops: [], conffiles: [], appends: [], keeps: [], execs: [], hmods: [], ret: 0, transferDefault: false, unknown: [] };
  let loop = null; // for X in a b c; do … done: the body runs once per item
  const vars = {};
  // "$mountpoint/x", "$rootfs/x", "$var/x" or "/x" → "x" (a path from /), or null.
  const absolute = (v) => {
    let m;
    v = v.replace(/^"(.*)"$/, '$1');
    if ((m = v.match(/^\$\{?(mountpoint|rootfs)\}?(\/.*)?$/))) return (m[2] || '/').replace(/^\/+/, '');
    if ((m = v.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(\/.*)?$/)) && vars[m[1]] != null) return `${vars[m[1]]}${m[2] || ''}`.replace(/^\/+/, '');
    if (v.startsWith('/')) return v.replace(/^\/+/, '');
    return null;
  };
  const strVars = {};
  const tempVars = new Set();
  const isTemp = (v) => {
    v = v.replace(/^"(.*)"$/, '$1');
    const m = v.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(\/.*)?$/);
    return /^\/tmp(\/|$)/.test(v) || !!(m && (m[1] === 'temppath' || tempVars.has(m[1])));
  };
  const expand = (t) => t.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, v) => (strVars[v] != null ? strVars[v] : all));
  const sedDeletes = [];
  // Helper functions that keep an existing config file (copy only when it isn't
  // there yet): what opkg's conffiles do. Other functions aren't understood.
  const keepFns = new Set();
  text = text.replace(/\r\n/g, '\n').replace(/^[ \t]*([A-Za-z_][A-Za-z0-9_]*)\s*\(\)\s*\{([\s\S]*?)\n[ \t]*\}[ \t]*$/gm, (all, name, body) => {
    if (/\[\s+-[ef]\s+"?\$\{?rootfs\}?\/\$1"?\s+\]\s*\|\|\s*(copy|cp)\b[^\n]*"?\$1"?\s+"?\$\{?rootfs\}?\/\$1"?/.test(body)) { keepFns.add(name); return ''; }
    return all;
  });
  // One command per line, or several separated by ";" (outside quotes).
  const commands = text.replace(/\\\n\s*/g, ' ').split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .flatMap((l) => l.match(/(?:[^;"']|"[^"]*"|'[^']*')+/g) || []);
  const handle = (line) => {
    let m;
    if ((m = line.match(/^cd\s+"?\$\{?transferpath\}?"?(\s*\|\|\s*return\s+\d+)?$/))) {
      // install scripts run in the transfer folder anyway
    } else if ((m = line.match(/^(?:local\s+)?([a-z_][A-Za-z0-9_]*)="?\$\{?temppath\}?(\/[^"]*)?"?$/))) {
      tempVars.add(m[1]); // a scratch folder in /tmp
    } else if ((m = line.match(/^(?:rm\s+-[rf]+|mkdir\s+-p|rmdir)\s+(\S+)$/)) && isTemp(m[1])) {
      // scratch files in /tmp
    } else if ((m = line.match(/^\[\s+-[ef]\s+"([^"]+)"\s+\]\s*&&\s*(.+)$/))) {
      // "[ -f X ] && …": settings backed up to /tmp before the copy and put back after
      const parts = m[2].split('&&').map((x) => x.trim());
      let okLine = true;
      for (const part of parts) {
        let c;
        if (/^mkdir\s+-p\s+"\$\(dirname\s+"[^"]+"\)"$/.test(part)) continue;
        if ((c = part.match(/^cp\s+(?:-\S+\s+)*"([^"]+)"\s+"([^"]+)"$/))) {
          if (isTemp(c[2]) && absolute(c[1]) !== null) { plan.keeps.push(absolute(c[1])); continue; }
          if (isTemp(c[1]) && absolute(c[2]) !== null) continue;
        }
        okLine = false;
      }
      if (!okLine) { plan.understood = false; plan.unknown.push(line); }
    } else if ((m = line.match(/^(?:copy|cp)(?:\s+-\S+)*\s+"?\$transferpath\/([^"\s]+)"?\s+"?([^"\s]+)"?$/))) {
      const srcSlash = /\/$/.test(m[1]);
      const src = m[1].replace(/\/+$/, '');
      const dest = m[2];
      let to = null;
      // For folders (hakchi's copy is rsync): "dir" goes inside the target,
      // "dir/" puts its contents there.
      let destDir = null;
      if ((m = dest.match(/^\$rootfs(\/.*)?$/))) destDir = (m[1] || '/').replace(/^\/+|\/+$/g, '');
      else if (/^\$\{?[A-Za-z_]/.test(dest) && !/^\$\{?(transferpath|preinitpath|installpath|temppath)\b/.test(dest) && absolute(dest) !== null) destDir = absolute(dest).replace(/\/+$/, '');
      if (/^\$preinitpath\/?$/.test(dest)) to = `etc/preinit.d/${path.posix.basename(src)}`;
      else if ((m = dest.match(/^\$preinitpath\/(.+)$/))) to = `etc/preinit.d/${m[1]}`;
      else if ((m = dest.match(/^\$rootfs\/(.+)$/))) to = m[1].endsWith('/') ? m[1] + path.posix.basename(src) : m[1];
      else if (/^\$\{?[A-Za-z_]/.test(dest) && !/^\$\{?(transferpath|preinitpath|installpath|temppath)\b/.test(dest) && absolute(dest)) {
        to = absolute(dest);
        if (to.endsWith('/')) to += path.posix.basename(src);
      }
      if (to || destDir !== null) plan.copies.push({ src, to: to ? to.replace(/^\/+/, '') : null, srcSlash, destDir });
      else { plan.understood = false; plan.unknown.push(line); }
    } else if (/^transfer_default$/.test(line)) {
      plan.transferDefault = true; // hakchi's default copy: every file to the same path
    } else if ((m = line.match(/^mkdir(?:\s+-p)?\s+(.+)$/))) {
      // Folders the package should have (empty ones too).
      for (const a of m[1].match(/"[^"]*"|\S+/g)) {
        const d = absolute(a.replace(/^"|"$/g, ''));
        if (d !== null && !/\$/.test(d)) plan.mkdirs.push(d.replace(/\/+$/, ''));
      }
    } else if ((m = line.match(/^chmod\s+(?:\+x|[au]\+x|0?7[57][57])\s+(.+)$/))) {
      // files made executable (globs: hakchi's exec folders already are)
      for (const a of m[1].match(/"[^"]*"\S*|\S+/g)) {
        const d = absolute(a.replace(/"/g, ''));
        if (d !== null && !/[*?$]/.test(d)) plan.execs.push(d);
      }
    } else if (/^chmod\s/.test(line)) {
      // other modes: left to the package
    } else if ((m = line.match(/^return\s+(\d+)$/))) {
      plan.ret = Number(m[1]);
    } else if ((m = line.match(/^(cfg_[A-Za-z0-9_]+)=(.*)$/))) {
      plan.cfg.push(`${m[1]}=${m[2]}`);
    } else if ((m = line.match(/^unset\s+(cfg_[A-Za-z0-9_]+)$/))) {
      plan.unsets.push(m[1]);
    } else if ((m = line.match(/^(?:local\s+)?([a-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)$/)) && absolute(m[2]) !== null) {
      vars[m[1]] = '/' + absolute(m[2]);
    } else if ((m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+"?([^"\s]+)"?$/)) && keepFns.has(m[1])) {
      plan.conffiles.push(m[2].replace(/^\/+/, ''));
    } else if ((m = line.match(/^(?:local\s+)?([a-z_][A-Za-z0-9_]*)="([^"$`]*)"$/)) && absolute(m[2]) === null) {
      strVars[m[1]] = m[2]; // a plain text value used below
    } else if ((m = line.match(/^echo\s+"([^"]*)"\s*>>\s*"?\$\{?rootfs\}?\/([^"\s]+)"?$/))) {
      plan.appends.push({ file: m[2], line: expand(m[1]) }); // a line added to a shared file
    } else if ((m = line.match(/^sed\s+(?:-i\s+)?"\/\^(.*?)\\?\$\/d"\s+(?:-i\s+)?"?\$\{?rootfs\}?\/([^"\s]+)"?$/))) {
      sedDeletes.push({ file: m[2], line: expand(m[1]), raw: line }); // removes that line first (so it's there once)
    } else if ((m = line.match(/^rm\s+(?:-[rf]+\s+)?"?\$\{?transferpath\}?\/([^"\s]+?)\/?"?$/))) {
      plan.drops.push(m[1]); // deleted from the hmod before hakchi copies it: not installed
    } else if ((m = line.match(/^rm\s+(?:-f\s+)?"?\$(preinitpath|rootfs)\/([^"\s]+)"?$/))) {
      plan.removes.push(m[1] === 'preinitpath' ? `/etc/preinit.d/${m[2]}` : `/${m[2]}`);
    } else if ((m = line.match(/^rm\s+(?:-f\s+)?"?([^"\s]+)"?$/)) && absolute(m[1]) !== null && !/[*?$]/.test(absolute(m[1]))) {
      plan.removes.push(`/${absolute(m[1])}`);
    } else {
      plan.understood = false;
      plan.unknown.push(line);
    }
  };
  // Loops: the body runs once per item, with the item in place of the variable.
  const runLoop = (lp) => {
    const items = expand(lp.list).match(/"[^"]*"\S*|\S+/g) || [];
    // Older hmods this one replaces: [ -f "$x" ] && pack_uninstall … over $installpath/hmod/uninstall-NAME
    if (lp.body.length === 1 && new RegExp(`^\\[\\s+-f\\s+"\\$\\{?${lp.v}\\}?"\\s+\\]\\s*&&\\s*pack_uninstall\\b`).test(lp.body[0])) {
      const names = items.map((it) => it.replace(/"/g, '').match(/^\$\{?installpath\}?\/hmod\/uninstall-(.+)$/));
      if (names.every(Boolean)) { plan.hmods.push(...names.map((n) => n[1])); return; }
    }
    for (const raw of items) {
      const it = raw.replace(/"/g, '');
      for (const b of lp.body) handle(b.split(`\${${lp.v}}`).join(it).split(`$${lp.v}`).join(it));
    }
  };
  for (const raw of commands) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let m;
    if (loop) {
      if (line === 'do') continue;
      if (/^do\s+/.test(line)) { loop.body.push(line.replace(/^do\s+/, '')); continue; }
      if (line === 'done') { const lp = loop; loop = null; runLoop(lp); continue; }
      loop.body.push(line);
    } else if ((m = line.match(/^for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+(.+)$/))) {
      loop = { v: m[1], list: m[2].trim(), body: [] };
    } else handle(line);
  }
  if (loop) { plan.understood = false; plan.unknown.push(`for ${loop.v} in … (no done)`); }
  for (const d of sedDeletes) {
    if (!plan.appends.some((a) => a.file === d.file && a.line === d.line)) { plan.understood = false; plan.unknown.push(d.raw); }
  }
  return plan;
}

// An uninstall script that only removes files, settings and lines its install
// script added: { ok, removes: [paths from /], lineDeletes: [{file, line}] }.
function readUninstall(text) {
  const vars = {};
  const expand = (t) => t.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, v) => (vars[v] != null ? vars[v] : all));
  const out = { ok: true, removes: [], lineDeletes: [] };
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => !l.trim().startsWith('#'))
    .flatMap((l) => l.match(/(?:[^;"']|"[^"]*"|'[^']*')+/g) || []).map((l) => l.trim()).filter(Boolean);
  for (const l of lines) {
    let m;
    if ((m = l.match(/^rm\s+(?:-[rf]+\s+)?"?(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)?(\/[^"\s]+)"?$/))) {
      const v = m[1] ? m[1].replace(/[${}]/g, '') : null;
      if (!v || ['rootfs', 'mountpoint'].includes(v)) out.removes.push(m[2].replace(/^\/+/, '').replace(/\/+$/, ''));
      else if (v === 'preinitpath') out.removes.push(`etc/preinit.d${m[2]}`);
    } else if ((m = l.match(/^(?:local\s+)?([a-z_][A-Za-z0-9_]*)="([^"$`]*)"$/))) vars[m[1]] = m[2];
    else if (/^(?:local\s+)?[a-z_][A-Za-z0-9_]*=\S+$/.test(l) || /^unset\s+cfg_[A-Za-z0-9_]+$/.test(l) || l === 'no-uninstall' || /^return\s+\d+$/.test(l)) continue;
    else if ((m = l.match(/^sed\s+(?:-i\s+)?"\/\^(.*?)\\?\$\/d"\s+(?:-i\s+)?"?\$\{?rootfs\}?\/([^"\s]+)"?$/))) out.lineDeletes.push({ file: m[2], line: expand(m[1]) });
    else { out.ok = false; break; }
  }
  return out;
}

function simpleUninstall(text) {
  const u = readUninstall(text);
  return u.ok && !u.lineDeletes.length;
}

// ---- menu paths ---------------------------------------------------------------
// hmods find the menu by hardcoded folders, or by hakchi's "$sftype-$sfregion"
// console code, which isn't the menu's folder on every console. These check every
// menu path against the console path database (src/paths.js) and propose fixes;
// a fix is only made when the user approves it (--fix).

const UI_REF = /\/usr\/share\/(clover-ui|ui\/(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?(?:-\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)?|[A-Za-z0-9_.-]+))((?:\/[^\s"'$`;|&)]*)?)/g;
const HAKCHI_CODE = /^\$\{?sftype\}?-\$\{?sfregion\}?$/;

function splitArgs(line) {
  return (line.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((a) => a.replace(/^["']|["']$/g, ''));
}

/** Every menu path a script mentions: [{ script, line, base, kind, folder, sub, role }]. */
function scriptUiRefs(name, text) {
  const refs = [];
  const assigned = {};
  for (const l of text.split('\n')) {
    const m = l.trim().match(/^(?:local\s+)?([A-Za-z_][A-Za-z0-9_]*)=["']?([^"'\s]*)["']?\s*$/);
    if (m) assigned[m[1]] = m[2];
    // The SNES consoles name their menu folder in /etc/clover/ui.
    const c = l.trim().match(/^(?:local\s+)?([A-Za-z_][A-Za-z0-9_]*)=["']?\$\((?:cat|head\s+-n\s*1)\s+["']?(?:\$\{?(?:rootfs|mountpoint|squashfs)\}?)?\/etc\/clover\/ui["']?\)["']?\s*$/);
    if (c) assigned[c[1]] = '@etc-clover-ui';
  }
  text.split('\n').forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const args = splitArgs(t);
    let src = null;
    let dst = null;
    if (/^(overmount|mount_bind)$/.test(args[0]) && args.length >= 3) [src, dst] = [args[1], args[2]];
    else if (args[0] === 'mount' && /(^|\s)(--bind|-o\s+\S*bind)/.test(t)) [src, dst] = args.slice(-2);
    for (const m of t.matchAll(UI_REF)) {
      const base = m[1] === 'clover-ui' ? 'clover-ui' : 'ui';
      let kind = 'clover-ui';
      let folder = '/usr/share/clover-ui';
      if (base === 'ui') {
        const x = m[2];
        folder = `/usr/share/ui/${x}`;
        if (!x.includes('$')) kind = 'literal';
        else if (HAKCHI_CODE.test(x)) kind = 'hakchi';
        else {
          const v = x.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
          kind = v && assigned[v[1]] === '@etc-clover-ui' ? 'etc-clover-ui'
            : v && assigned[v[1]] && HAKCHI_CODE.test(assigned[v[1]]) ? 'hakchi' : 'variable';
        }
      }
      const role = src && src.includes(m[0]) ? 'source' : dst && dst.includes(m[0]) ? 'target' : 'other';
      refs.push({ script: name, line: i + 1, text: m[0], base, kind, folder, sub: (m[3] || '').replace(/^\/+/, ''), role, srcArg: role === 'target' ? src : null });
    }
  });
  return refs;
}

function typesFor(ref) {
  const all = Object.keys(PATHS.UI_DIRS);
  if (ref.kind === 'clover-ui') return PATHS.typesForDir('/usr/share/clover-ui');
  if (ref.kind === 'literal') return PATHS.typesForDir(ref.folder);
  if (ref.kind === 'hakchi') return all.filter((t) => PATHS.UI_DIRS[t].dir === `/usr/share/ui/${t}`);
  if (ref.kind === 'etc-clover-ui') return all.filter((t) => PATHS.UI_DIRS[t].etcCloverUi);
  return all.filter((t) => PATHS.UI_DIRS[t].dir.startsWith('/usr/share/ui/'));
}

function consoleList(types) {
  const out = [];
  const rest = new Set(types);
  for (const f of P.FAMILIES) {
    const ofFamily = Object.keys(P.CONSOLE_TYPES).filter((t) => P.CONSOLE_TYPES[t] === f);
    if (ofFamily.every((t) => rest.has(t))) { out.push(f); ofFamily.forEach((t) => rest.delete(t)); }
  }
  return [...out, ...[...rest].sort()];
}

/** A file in the package whose path differs from want only by near-miss folder or file names. */
function nearPath(want, paths) {
  const ws = want.split('/');
  return paths.find((p) => {
    const ps = p.split('/');
    if (ps.length !== ws.length || p === want) return false;
    return ps.every((s, i) => s === ws[i] || PATHS.similar(s, ws[i]));
  });
}

function uiCheck({ data, preinit, id, fixSel, ok, review, fixes }) {
  const files = () => data.filter((e) => e.type === 'file').map((e) => e.path);
  const refs = preinit.flatMap((s) => scriptUiRefs(s.name, s.data.toString('utf8').replace(/\r\n/g, '\n')));
  const result = { needsPaths: false, consoles: null, storage: new Set(), note: null, covers: [], themeStore: null };
  const propose = (text, apply) => {
    const n = fixes.length + 1;
    const on = fixSel === 'all' || (Array.isArray(fixSel) && fixSel.includes(n));
    fixes.push({ n, text, applied: on });
    if (on) apply();
    return on;
  };
  const editHooks = (fn) => preinit.forEach((s) => { s.data = Buffer.from(fn(s.data.toString('utf8'))); });
  const renameData = (fn) => data.forEach((e) => { e.path = fn(e.path); });

  // Files kept in /usr/share/clover-ui only to be bind-mounted onto the real menu.
  const sources = refs.filter((r) => r.role === 'source');
  const cloverTargets = refs.filter((r) => r.base === 'clover-ui' && r.role === 'target');
  const storageMode = sources.some((r) => r.base === 'clover-ui') && !cloverTargets.length;
  const dataRefs = data.filter((e) => e.type === 'file').map((e) => {
    const m = ('/' + e.path).match(/^\/usr\/share\/(clover-ui|ui\/([A-Za-z0-9_.-]+))\/(.*)$/);
    if (!m) return null;
    const base = m[1] === 'clover-ui' ? 'clover-ui' : 'ui';
    return { script: null, entry: e, base, kind: base === 'clover-ui' ? 'clover-ui' : 'literal', folder: base === 'clover-ui' ? '/usr/share/clover-ui' : `/usr/share/ui/${m[2]}`, sub: m[3], role: base === 'clover-ui' && storageMode ? 'storage' : 'target' };
  }).filter(Boolean);
  if (!refs.length && !dataRefs.length) return result;
  for (const r of dataRefs) if (r.role === 'storage') result.storage.add(r.entry.path);

  // 1. Bind mounts of files the package doesn't have (or has under a slightly different name).
  const have = new Set(files());
  for (const r of sources) {
    const raw = r.text.replace(/^\/+/, '');
    if (!raw.startsWith('usr/share/') || have.has(raw)) continue;
    const near = nearPath(raw, files());
    if (near) {
      propose(`${r.script} line ${r.line} bind-mounts /${raw}, but the package has the file as /${near}. Rename the file to /${raw}`, () => {
        const e = data.find((x) => x.path === near);
        if (e) e.path = raw;
      });
    } else if (dataRefs.length) {
      review(`${r.script} line ${r.line} bind-mounts /${raw}, which isn't in the package`);
    }
  }

  // 2. Menu paths that don't exist, but nearly do.
  const targets = [...refs.filter((r) => r.role !== 'source' && !(r.base === 'clover-ui' && storageMode)), ...dataRefs.filter((r) => r.role === 'target')];
  const familiesOf = (r) => {
    const fams = [...new Set(typesFor(r).map((t) => P.CONSOLE_TYPES[t]))];
    if (fams.length) return fams;
    const named = r.folder.match(/\/usr\/share\/ui\/([a-z]+)-[a-z]+$/);
    return named && P.FAMILIES.includes(named[1]) ? [named[1]] : [];
  };
  const nearSeen = new Map();
  for (const r of targets) {
    if (!r.sub) continue;
    for (const f of familiesOf(r)) {
      const c = PATHS.checkUiPath(f, r.sub);
      if (c.status !== 'near') continue;
      const segs = r.sub.split('/');
      const at = segs.indexOf(c.wrong);
      const from = `/${segs.slice(0, at + 1).join('/')}${at + 1 < segs.length ? '/' : ''}`;
      const to = `/${[...segs.slice(0, at), c.right].join('/')}${at + 1 < segs.length ? '/' : ''}`;
      const key = `${from}>${to}`;
      if (!nearSeen.has(key)) nearSeen.set(key, { from, to, f, examples: [] });
      nearSeen.get(key).examples.push(r.script ? `${r.script} line ${r.line}` : `/${r.entry.path}`);
    }
  }
  for (const { from, to, f, examples } of nearSeen.values()) {
    const where = [...new Set(examples)];
    const applied = propose(`${where.slice(0, 3).join(', ')}${where.length > 3 ? ` and ${where.length - 3} more` : ''}: the ${f.toUpperCase()} menu has ...${to}, not ...${from} (console path database). Change ${from} to ${to} everywhere in the package`, () => {
      editHooks((t) => t.split(from).join(to));
      renameData((p) => ('/' + p).split(from).join(to).slice(1));
    });
    if (applied) for (const r of targets) if (r.sub) r.sub = ('/' + r.sub).split(from).join(to).slice(1);
  }

  // 3. Menu folders that are only right on some consoles.
  const scriptTargets = targets.filter((r) => r.script && r.base === 'ui');
  const partial = scriptTargets.filter((r) => {
    const fams = familiesOf(r);
    const types = typesFor(r);
    return r.kind !== 'variable' && fams.length && PATHS.uiTypes().filter((t) => fams.includes(P.CONSOLE_TYPES[t])).some((t) => !types.includes(t));
  });
  let widened = false;
  let uiFixN = 0;
  if (partial.length) {
    const folders = [...new Set(partial.map((r) => r.folder))];
    const fams = [...new Set(partial.flatMap(familiesOf))];
    const missed = PATHS.uiTypes().filter((t) => fams.includes(P.CONSOLE_TYPES[t]) && !partial.every((r) => typesFor(r).includes(t)));
    const why = missed.map((t) => `${t}${t === 'snes-jpn' ? ' (Super Famicom)' : ''} has its menu in ${PATHS.UI_DIRS[t].dir}`).join('; ');
    const hak = partial.some((r) => r.kind === 'hakchi');
    widened = propose(`the boot script${new Set(partial.map((r) => r.script)).size > 1 ? 's find' : ' finds'} the menu as ${folders.join(', ')}${hak ? ', which hakchi makes from its console code ($sftype-$sfregion)' : ''}; that's only the menu's folder on ${consoleList(PATHS.uiTypes().filter((t) => partial.every((r) => typesFor(r).includes(t)))).join(', ') || 'no console'}. ${why}. Use $CONSOLE_UI from console-base's /usr/lib/console/paths instead, which is right on every console${hak ? ' (and drop the lines that only worked out the old folder)' : ''}`, () => {
      const pats = [...new Set(partial.map((r) => r.folder))].sort((a, b) => b.length - a.length);
      editHooks((t) => {
        for (const f of pats) t = t.replace(new RegExp(f.replace(/[$.{}]/g, '\\$&') + '(?=[/"\'\\s]|$)', 'g'), '$CONSOLE_UI');
        // Lines that only worked out the old folder.
        const lines = t.split('\n');
        const drop = new Set();
        lines.forEach((l, i) => {
          const m = l.trim().match(/^(?:local\s+)?([A-Za-z_][A-Za-z0-9_]*)=["']?\$\{?sftype\}?-\$\{?sfregion\}?["']?$/);
          if (m && !lines.some((o, j) => j !== i && new RegExp(`\\$\\{?${m[1]}\\b`).test(o))) drop.add(i);
        });
        const rest = lines.filter((_, i) => !drop.has(i)).join('\n');
        lines.forEach((l, i) => { if (l.trim() === 'softwareCheck' && !/\$\{?(sftype|sfregion|gamepath)\b/.test(rest)) drop.add(i); });
        return lines.filter((_, i) => !drop.has(i)).join('\n');
      });
    });
    uiFixN = fixes.length;
    if (widened) {
      result.needsPaths = true;
      for (const r of partial) { r.kind = 'console-ui'; }
    }
  }
  const variable = scriptTargets.filter((r) => r.kind === 'variable');
  if (variable.length) review(`${variable[0].script} line ${variable[0].line} finds the menu through ${variable[0].folder}, a variable the converter can't follow; check it's right on every console the package is for`);

  // Which consoles the package works on: the menu folders, and paths that are missing.
  const allUi = PATHS.uiTypes();
  let types = new Set(allUi);
  const reasons = [];
  for (const r of targets) {
    const ts = r.kind === 'console-ui' ? allUi.filter((t) => familiesOf(r).includes(P.CONSOLE_TYPES[t]) || !familiesOf(r).length) : typesFor(r);
    for (const t of [...types]) if (!ts.includes(t)) types.delete(t);
  }
  const unchecked = new Set();
  let checked = 0;
  const added = new Set();
  const typeMissing = new Map();
  for (const r of targets) {
    if (!r.sub) continue;
    for (const t of [...types]) {
      const c = PATHS.checkUiPathFor(t, r.sub);
      if (c.status !== 'missing' && !(c.status === 'near' && PATHS.UI_TYPE_FILES[t] && PATHS.checkUiPath(P.CONSOLE_TYPES[t], r.sub).status === 'known')) continue;
      // A file the package installs can be new; a bind mount needs the file to be there.
      if (r.role !== 'target' || !r.script) { added.add(r.script ? `${r.folder}/${r.sub}` : `/${r.entry.path}`); continue; }
      if (!typeMissing.has(t)) typeMissing.set(t, new Map());
      typeMissing.get(t).set(r.sub, c.status === 'near' ? c.fix : null);
    }
  }
  // Group by family when every console of it misses the same paths.
  const groups = new Map();
  for (const [t, subs] of typeMissing) {
    types.delete(t);
    const key = [...subs].map(([s, f]) => `${s}>${f}`).join('|');
    if (!groups.has(key)) groups.set(key, { ts: [], subs });
    groups.get(key).ts.push(t);
  }
  for (const { ts, subs } of groups.values()) {
    const names = consoleList(ts).map((n) => (P.FAMILIES.includes(n) ? `the ${n.toUpperCase()} menu` : n === 'snes-jpn' ? 'snes-jpn (Super Famicom)' : n));
    const list = [...subs].slice(0, 2).map(([s, f]) => (f ? `${s} (it has ${f})` : s));
    reasons.push(`${names.join(', ')} ${names.length > 1 ? 'have' : 'has'} no ${list.join(', ')}${subs.size > 2 ? ` (and ${subs.size - 2} more)` : ''}`);
  }
  if (added.size) review(`${[...added].slice(0, 3).join(', ')}${added.size > 3 ? ` and ${added.size - 3} more` : ''}: new to the menu folder (the menu has no such file${added.size > 1 ? 's' : ''}), so nothing in the menu uses ${added.size > 1 ? 'them' : 'it'} unless the package also changes what reads ${added.size > 1 ? 'them' : 'it'}`);
  for (const r of targets) {
    if (!r.sub) continue;
    for (const t of [...types]) {
      const c = PATHS.checkUiPathFor(t, r.sub);
      if (c.status === 'known') checked++;
      else if (c.status !== 'near' && c.status !== 'missing') unchecked.add(`${t}: ${r.sub}`);
    }
  }
  if (checked) ok(`${checked} menu path checks passed against the console path database (each path on each console)`);
  if (unchecked.size) {
    const u = [...unchecked];
    review(`${u.length} menu path(s) aren't in the console path database, so they weren't checked: ${u.slice(0, 3).join('; ')}${u.length > 3 ? '; …' : ''}. "cpkg-installer paths --scan" on a console lists what's really there`);
  }
  if (targets.length) {
    result.consoles = [...types];
    result.note = [
      widened ? 'the menu is found with $CONSOLE_UI' : null,
      targets.some((r) => r.kind === 'etc-clover-ui') ? 'it finds the menu from /etc/clover/ui, which every SNES console has' : null,
      partial.length && !widened ? `the menu folder it uses is only right on these; FIX ${uiFixN} would change that` : null,
      ...reasons,
    ].filter(Boolean).join('; ');
  }

  // What the package lays its files over: the Covers field.
  result.covers = [];
  for (const r of targets) {
    if (!r.script || r.role !== 'target' || !r.sub) continue;
    if (['console-ui', 'hakchi', 'etc-clover-ui'].includes(r.kind)) result.covers.push(`$CONSOLE_UI/${r.sub}`);
    else if (r.kind === 'clover-ui') result.covers.push(`/usr/share/clover-ui/${r.sub}`);
    else if (r.kind === 'literal') result.covers.push(`${r.folder}/${r.sub}`);
  }

  // 4. Files kept in the NES menu's folder.
  if (storageMode && dataRefs.some((r) => r.role === 'storage')) {
    const to = `/${themeDir(id, targets.flatMap(familiesOf))}`;
    const moved = propose(`it keeps its files in /usr/share/clover-ui only to bind-mount them onto the menu. That's the NES menu's own folder, and other themes keep their files there too: two such packages would own the same files, and opkg refuses the second. Keep them in ${to} instead`, () => {
      editHooks((t) => t.replace(/\/usr\/share\/clover-ui(?=[/"'\s]|$)/g, to));
      renameData((p) => p.replace(/^usr\/share\/clover-ui(?=\/|$)/, to.slice(1)));
    });
    if (moved) {
      result.storage = new Set([...result.storage].map((p) => p.replace(/^usr\/share\/clover-ui(?=\/|$)/, to.slice(1))));
      result.themeStore = to.slice(1);
    }
  }
  return result;
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function validId(s) {
  return /^[a-z0-9]+(?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9]+(?:[a-z0-9-]*[a-z0-9])?)+$/.test(s);
}

/** Read an hmod (gzipped tar, plain tar, or a folder) into [{ path, type, mode, data, link }]. */
function readHmod(input) {
  if (fs.statSync(input).isDirectory()) {
    const out = [];
    const walk = (rel) => {
      for (const ent of fs.readdirSync(path.join(input, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${ent.name}` : ent.name;
        const full = path.join(input, r);
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) out.push({ path: r, type: 'symlink', link: fs.readlinkSync(full), mode: 0o777 });
        else if (st.isDirectory()) { out.push({ path: r, type: 'dir', mode: st.mode & 0o777 }); walk(r); }
        else out.push({ path: r, type: 'file', mode: st.mode & 0o777, data: fs.readFileSync(full) });
      }
    };
    walk('');
    return out;
  }
  const buf = fs.readFileSync(input);
  const tarBuf = buf[0] === 0x1f && buf[1] === 0x8b ? gunzip(buf) : buf;
  return untar(tarBuf);
}

function lf(buf) {
  return Buffer.from(String(buf).replace(/\r\n/g, '\n'));
}

// Where a theme package keeps its files: Theme Selector's own layout
// (/usr/share/themes/<console family>/<name>/resources/…), so Theme Selector lists
// it like its own themes. Without a single family, the package's own folder.
const THEME_DIR_FAMILY = { nes: 'nes', snes: 'snes' };
function themeDir(id, fams) {
  const f = [...new Set(fams)].filter((x) => THEME_DIR_FAMILY[x]);
  return f.length === 1 ? `usr/share/themes/${THEME_DIR_FAMILY[f[0]]}/${id}` : `usr/share/${id}`;
}

// A theme manager (Theme Selector) applies themes itself: then a theme's own boot
// hook does nothing, and the theme is picked in the manager.
const THEME_MANAGER_CHECK = `# A theme manager (Theme Selector) applies themes itself: pick this one there.
for m in /etc/preinit.d/b8024_themeselector /etc/console/theme-manager; do
  [ -e "$m" ] && exit 0
done
`;

function hookWrapper(kind, original, body, settings = [], paths = false, themeCheck = false) {
  return `#!/bin/sh
# Converted by "cpkg-installer convert" from the hmod's ${kind} ${original}.
# hakchi ran it in its preinit, before the system was fully up, with paths under
# $mountpoint. This runs at every boot from console-base (/etc/init.d/S05console-base),
# after the system is up and before the menu starts, with hakchi's functions loaded.
case "$1" in start|"") ;; *) exit 0 ;; esac
${themeCheck ? THEME_MANAGER_CHECK : ''}source /etc/preinit
script_init
${paths ? '# CONSOLE_UI: the menu\'s folder on this console (from console-base).\n. /usr/lib/console/paths\n[ -n "$CONSOLE_UI" ] || exit 0\n' : ''}${settings.length ? `# Set by the hmod's install script; installing the package means they apply.\n${settings.join('\n')}\n` : ''}hmod_preinit(){
${body.replace(/\s+$/, '')}
}
hmod_preinit
exit 0
`;
}

/**
 * Convert. opts: { out, id, console, version, maintainer }
 * Returns { dir, control, report: [{ level: 'ok'|'review'|'error', text }] }.
 */
function convert(input, opts = {}) {
  const report = [];
  const ok = (text) => report.push({ level: 'ok', text });
  const review = (text) => report.push({ level: 'review', text });
  const error = (text) => report.push({ level: 'error', text });

  const entries = readHmod(input).filter((e) => e.path && !e.path.startsWith('../'));
  const base = path.basename(input).replace(/\.hmod$/i, '').replace(/\/$/, '');
  const top = (e) => !e.path.includes('/');

  // Hakchi2 CE's wrapper-folder mistake: everything inside one folder.
  const roots = [...new Set(entries.map((e) => e.path.split('/')[0]))];
  if (roots.length === 1 && entries.length > 1 && !['bin', 'etc', 'usr', 'lib', 'sbin', 'var', 'opt'].includes(roots[0])) {
    error(`everything is inside one folder (${roots[0]}/); hakchi copies the hmod's root to /, so these files would land in /${roots[0]}/`);
  }

  // Readme and front matter.
  const readmeEntry = entries.find((e) => top(e) && e.type === 'file' && /^readme(\.(md|txt))?$/i.test(e.path));
  const readmeText = readmeEntry ? readmeEntry.data.toString('utf8') : '';
  let { front, body } = parseReadme(readmeText);
  if (!readmeEntry) review('no readme: Name, Creator, Category and Version are unknown');
  else if (!Object.keys(front).length) {
    ({ front, body } = parseReadme(readmeText.replace(/^\s+/, '')));
    if (Object.keys(front).length) review(`${readmeEntry.path}: the front matter isn't at the very top (there's a blank line first), so Hakchi2 CE ignores it; read it anyway`);
    else review(`${readmeEntry.path} has no front matter`);
  }

  // Fields given on the command line (or typed at the prompts) win over the readme.
  const readFront = { ...front };
  for (const [k, o] of [['Name', 'name'], ['Creator', 'creator'], ['Category', 'category']]) {
    if (opts[o]) { front[k] = opts[o]; ok(`${k} ${opts[o]} (given)`); }
  }
  // What nobody said: the CLI asks for these (or they stay blank).
  const missing = [];
  if (!front.Name) missing.push('name');
  if (!front.Creator) missing.push('creator');
  if (!opts.version && !front.Version) missing.push('version');
  if (!front.Category) missing.push('category');

  // Package ID.
  let id = opts.id;
  if (id) ok(`Package ${id} (given)`);
  else if (validId(base)) { id = base; ok(`Package ${id} (the hmod's file name)`); }
  else {
    const who = slug((front.Creator || '').replace(/\([^)]*\)/g, '').split(/[\/,&]| and /i)[0]);
    id = `${who || 'unknown'}.${slug(front.Name || base)}`;
    if (who) review(`Package ${id}: suggested from Creator and Name, because "${base}" isn't a Package ID (author.name, lowercase). Confirm it, or convert again with --id`);
    else review(`Package ${id}: the author isn't known, so the ID is in the "unknown" namespace, which marks packages without a known author. Give the Creator (--creator) or the ID (--id) if you know them`);
  }
  if (!validId(id)) error(`"${id}" isn't a valid Package ID (lowercase letters, digits, hyphens; at least two parts separated by dots)`);

  // Version.
  let version = opts.version || front.Version || '';
  const date = version.match(/^(\d{4})[-./](\d{2})[-./](\d{2})$/);
  if (opts.version) ok(`Version ${version} (given)`);
  else if (date) { version = `${date[1]}${date[2]}${date[3]}`; review(`Version ${version}, from the date ${front.Version}`); }
  else if (version && /^(\d+:)?[0-9][A-Za-z0-9.+~-]*$/.test(version.replace(/^v/i, ''))) { version = version.replace(/^v/i, ''); ok(`Version ${version}`); }
  else if (version) { const v = version.replace(/^v/i, '').replace(/[^A-Za-z0-9.+~-]+/g, '.'); review(`Version "${front.Version}" isn't a Debian version; using ${v}`); version = /^[0-9]/.test(v) ? v : `0.${v}`; }
  else { version = '1.0.0'; review('no Version in the readme; using 1.0.0'); }

  // Section.
  const cat = front.Category || '';
  const section = (CATEGORIES.find(([re]) => re.test(cat)) || [null, 'tools'])[1];
  if (cat && CATEGORIES.some(([re]) => re.test(cat))) ok(`Section ${section} (Category: ${cat})`);
  else review(`Section ${section}: ${cat ? `Category "${cat}" doesn't map to a section` : 'no Category'}; check it`);

  // Sort the hmod's contents.
  const scripts = {};
  const preinit = [];
  const data = [];
  let skipped = 0;
  for (const e of entries) {
    if (top(e) && e.type === 'file' && (/^readme(\..*)?$/i.test(e.path) || /\.(txt|md)$/i.test(e.path))) { skipped++; continue; }
    if (top(e) && e.type === 'file' && ['install', 'uninstall', 'transfer'].includes(e.path)) { scripts[e.path] = e; continue; }
    if (/\.hmod$/i.test(e.path)) { review(`${e.path}: an hmod inside the hmod is skipped (hakchi skips it too)`); continue; }
    const pm = e.path.match(/^etc\/preinit\.d\/([bp][0-9a-fA-F]{4}_[^/]+)$/);
    if (pm && e.type === 'file') { preinit.push({ name: pm[1], data: e.data }); continue; }
    if (e.path.startsWith('etc/preinit.d/') && e.type === 'file') { review(`${e.path}: not a b????_*/p????_* name, so hakchi never ran it; dropped`); continue; }
    if (e.path === 'etc/preinit.d' && e.type === 'dir') continue;
    data.push(e);
  }
  if (skipped) ok(`left out ${skipped} readme/text file(s) at the top (hakchi deletes them too)`);

  // Install scripts that place the hmod's files themselves.
  const plan = scripts.install ? readInstall(scripts.install.data.toString('utf8')) : null;
  let generatedPreinst = null;
  // Files the install script deletes from the hmod before hakchi copies it.
  if (plan && plan.drops.length) {
    const before = data.length;
    for (let i = data.length - 1; i >= 0; i--) {
      if (plan.drops.some((d) => data[i].path === d || data[i].path.startsWith(d + '/'))) data.splice(i, 1);
    }
    ok(`left out ${plan.drops.join(', ')}: the install script deletes ${plan.drops.length > 1 ? 'them' : 'it'} from the hmod before hakchi copies it (${before - data.length} entr${before - data.length === 1 ? 'y' : 'ies'})`);
  }
  if (plan && plan.understood) {
    // Folder copies become one copy per file inside.
    plan.copies = plan.copies.flatMap((c) => {
      const inside = data.filter((e) => e.type === 'file' && (c.src === '.' || e.path.startsWith(c.src + '/')));
      const isFile = data.some((e) => e.path === c.src && e.type === 'file');
      if (isFile || !inside.length) return c.to ? [c] : [{ ...c, to: null }];
      if (c.destDir === null) return [c];
      const base = c.srcSlash || c.src === '.' ? c.destDir : [c.destDir, path.posix.basename(c.src)].filter(Boolean).join('/');
      return inside.map((e) => ({ src: e.path, to: [base, c.src === '.' ? e.path : e.path.slice(c.src.length + 1)].filter(Boolean).join('/'), folder: c.src }));
    });
    const byPath = new Map(data.map((e) => [e.path, e]));
    const missing = plan.copies.filter((c) => !c.to || !byPath.has(c.src) || byPath.get(c.src).type !== 'file');
    if (missing.length) {
      plan.understood = false;
      plan.unknown.push(...missing.map((c) => `copy of ${c.src}, which isn't in the hmod`));
    }
  }
  if (plan && plan.understood) {
    const byPath = new Map(data.map((e) => [e.path, e]));
    const used = new Set(plan.copies.map((c) => c.src));
    const placed = [];
    for (const c of plan.copies) {
      const e = byPath.get(c.src);
      const pm = c.to.match(/^etc\/preinit\.d\/([bp][0-9a-fA-F]{4}_[^/]+)$/);
      if (pm) preinit.push({ name: pm[1], data: e.data });
      else placed.push({ ...e, path: c.to });
    }
    // hakchi copies the rest only when install returns 0, or calls transfer_default.
    const copyRest = plan.ret === 0 || plan.transferDefault;
    const rest = data.filter((e) => !used.has(e.path) || plan.transferDefault);
    const unused = !copyRest ? rest.filter((e) => e.type !== 'dir') : [];
    data.length = 0;
    data.push(...(copyRest ? rest : []), ...placed);
    for (const d of [...new Set(plan.mkdirs)]) if (d && !data.some((e) => e.path === d || e.path.startsWith(d + '/'))) data.push({ path: d, type: 'dir' });
    const did = [
      plan.copies.length ? `copies ${(() => {
        const folders = new Map();
        const singles = [];
        for (const c of plan.copies) {
          if (c.folder) folders.set(c.folder, [...(folders.get(c.folder) || []), c]);
          else singles.push(`${c.src} → /${c.to}`);
        }
        return [...singles, ...[...folders].map(([f, cs]) => `${f}/ (${cs.length} files) → /${cs[0].to.slice(0, cs[0].to.length - cs[0].src.slice(f.length + 1).length).replace(/\/$/, '')}/`)].join(', ');
      })()}` : '',
      plan.removes.length ? `deletes ${plan.removes.join(', ')}` : '',
      plan.cfg.length ? `sets ${plan.cfg.join(', ')}` : '',
      plan.transferDefault ? "runs hakchi's default copy (transfer_default)" : '',
      plan.mkdirs.length ? `makes ${new Set(plan.mkdirs).size} folder(s)` : '',
      plan.execs.length ? `makes ${plan.execs.length} file(s) executable` : '',
      plan.keeps.length ? `keeps ${plan.keeps.map((k) => `/${k}`).join(', ')} across reinstalls` : '',
      plan.hmods.length ? `uninstalls older hmods (${plan.hmods.join(', ')})` : '',
    ].filter(Boolean).join('; ');
    // Files made executable keep that mode in the package.
    for (const x of plan.execs) for (const e of data) if (e.path === x && e.type === 'file') e.mode = (e.mode || 0o644) | 0o755;
    ok(`install script understood: it ${did || 'does nothing'}${plan.ret !== 0 ? ` (and returns ${plan.ret}${plan.transferDefault ? '' : ', so hakchi copied nothing else'})` : ''}`);
    if (unused.length) ok(`left out ${unused.map((e) => e.path).join(', ')}: the install script never copies ${unused.length > 1 ? 'them' : 'it'}, so hakchi never installed ${unused.length > 1 ? 'them' : 'it'} either`);
    const own = new Set([...data.map((e) => '/' + e.path)]);
    const others = plan.removes.filter((r) => !own.has(r));
    const parts = [];
    if (plan.hmods.length) {
      parts.push(`# The hmod's install script uninstalled these older hmods (and earlier versions of
# itself) first. A package can't uninstall hmods, so it refuses while one is there.
for f in ${plan.hmods.map((h) => `/var/lib/hakchi/hmod/uninstall-${h.replace(/[^A-Za-z0-9_.*+-]/g, '')}`).join(' ')}; do
  if [ -e "$f" ]; then
    echo "The hmod \${f##*/uninstall-} is installed. Uninstall it in Hakchi2 CE first, then install this package again."
    exit 1
  fi
done`);
      review(`the install script uninstalled the older hmods ${plan.hmods.join(', ')} first; the package's preinst now refuses to install while one of them is installed`);
    }
    if (others.length) {
      parts.push(`# The hmod's install script deleted these files first. A package can't delete
# another mod's files, so it refuses to install while they're there instead.
for f in ${others.map((r) => `"${r}"`).join(' ')}; do
  if [ -e "$f" ]; then
    echo "$f is on the console (from an hmod version of this mod?). Uninstall that hmod in Hakchi2 CE first, then install this package again."
    exit 1
  fi
done`);
      review(`the install script deleted ${others.length > 4 ? `${others.length} files (${others.slice(0, 3).join(', ')}, …)` : others.join(', ')} first; the package's preinst now refuses to install while ${others.length > 1 ? 'any of them exists' : 'it exists'}. Check that's what you want`);
    }
    if (parts.length) generatedPreinst = `#!/bin/sh\n# Generated by "cpkg-installer convert" from the hmod's install script.\n${parts.join('\n')}\nexit 0\n`;
  }

  if (plan && plan.understood && plan.unsets.length) review(`the install script also unset hakchi setting${plan.unsets.length > 1 ? 's' : ''} ${plan.unsets.join(', ')}; a package doesn't change hakchi's settings, so that's left out`);

  // Tools that write to a disk or flash device (partitioning an SD card, say) are
  // one-time jobs, not something to keep installed.
  const allScripts = [...Object.values(scripts), ...preinit].map((x) => x.data.toString('utf8')).join('\n');
  const disk = allScripts.match(/\bdd\b[^\n]*\bof=\/dev\/\S+|\b(sfdisk|fdisk|parted|mkfs(\.\w+)?|mke2fs|mkdosfs|mkntfs|flash_erase|nandwrite|ubiformat)\b[^\n]*/);
  // Edits to hakchi's own commands (Theme Selector hooks /bin/chmenu, say): a
  // package can't own those files, so it needs hand-made postinst/prerm scripts.
  const HAKCHI_CMDS = 'chmenu|hakchi|hmod|hsqs|memboot|reboot_kexec|remote-exec|uistart|uistop|service|detached|gameover|recovery|test-menu|clover-[a-z-]+-wr';
  const hakRef = allScripts.match(new RegExp(`\\$\\{?rootfs\\}?\\/bin\\/(${HAKCHI_CMDS})\\b`));
  if (hakRef && (/\bsed\s+(-[a-z]*\s+)*-i\b/.test(allScripts) || new RegExp(`>>?\\s*"?\\$\\{?rootfs\\}?\\/bin\\/${hakRef[1]}\\b`).test(allScripts))) {
    review(`its scripts edit hakchi's own command /bin/${hakRef[1]}. A package can't own or patch hakchi's files on its own: this needs a hand-made postinst that adds the change and a prerm that takes it out again`);
  }
  if (disk) error(`its scripts write to a disk or flash device (${disk[0].trim().slice(0, 60)}): that's a one-time system job, not something to install as a package. Run it as an hmod with Hakchi2 CE`);

  // Fixes the user approves with --fix.
  const fixes = [];
  const fixSel = opts.fix === 'all' || opts.fix === true ? 'all' : opts.fix ? String(opts.fix).split(',').map((x) => Number(x.trim())).filter(Boolean) : null;
  for (const s of [...preinit]) {
    if (!/debug|test/i.test(s.name.replace(/^[bp][0-9a-fA-F]{4}_/, ''))) continue;
    const n = fixes.length + 1;
    const on = fixSel === 'all' || (Array.isArray(fixSel) && fixSel.includes(n));
    fixes.push({ n, applied: on, text: `etc/preinit.d/${s.name} looks like a debugging script (its name says so), and it was installed too. Leave it out of the package` });
    if (on) preinit.splice(preinit.indexOf(s), 1);
  }

  // Menu files: at the top of the hmod (resources/…, which would land in the
  // console's root, where the menu never looks), or installed straight over the
  // menu's own files in /usr/share/clover-ui. A package can't replace firmware
  // files: on hakchi's overlay, removing it would delete the originals too (and
  // the installer refuses to overwrite them). So they're kept in the package's
  // own folder and bind-mounted over the menu's files at boot, as the SNES themes
  // do; removing the package brings the originals back.
  let menuBinds = [];
  let menuStore = null;
  const cloverStore = preinit.some((x) => scriptUiRefs(x.name, x.data.toString('utf8')).some((r) => r.base === 'clover-ui' && r.role === 'source'));
  const menuCands = data.filter((e) => e.type === 'file').map((e) => {
    if (/^resources\//.test(e.path)) return { e, sub: e.path, root: true };
    const m = e.path.match(/^usr\/share\/clover-ui\/(resources\/.*)$/);
    return m && !cloverStore ? { e, sub: m[1], root: false } : null;
  }).filter(Boolean);
  if (menuCands.length) {
    const known = (f, c) => PATHS.checkUiPath(f, c.sub).status === 'known';
    const fam = menuCands.some((c) => !c.root) ? 'nes'
      : menuCands.filter((c) => known('nes', c)).length >= menuCands.filter((c) => known('snes', c)).length ? 'nes' : 'snes';
    const stock = menuCands.filter((c) => known(fam, c));
    const fresh = menuCands.filter((c) => !stock.includes(c));
    const rootN = menuCands.filter((c) => c.root).length;
    const where = rootN ? `${rootN} file(s) are in resources/ at the top of the hmod, so they'd be installed in /resources/, at the console's root, where the menu never looks. ` : '';
    const n = fixes.length + 1;
    const on = fixSel === 'all' || (Array.isArray(fixSel) && fixSel.includes(n));
    const list = (cs) => `${cs.slice(0, 3).map((c) => c.sub).join(', ')}${cs.length > 3 ? ', …' : ''}`;
    const store = themeDir(id, [fam]);
    if (stock.length) {
      fixes.push({ n, applied: on, text: `${where}${stock.length} of them replace the ${fam.toUpperCase()} menu's own files (${list(stock)}; console path database). A package can't overwrite firmware files: the installer refuses, and on hakchi's overlay removing the package would delete the originals. Keep them in /${store}/ (Theme Selector's layout, so it can use the theme too) and bind-mount them over the menu's files at boot with a boot hook (using $CONSOLE_UI, so it works on every ${fam.toUpperCase()} console); removing the package brings the originals back${fresh.length && fam === 'nes' ? `. The ${fresh.length} new file(s) go into the menu folder (${list(fresh)})` : ''}` });
      if (on) {
        for (const c of stock) c.e.path = `${store}/${c.sub}`;
        for (const c of fresh) c.e.path = fam === 'nes' ? `usr/share/clover-ui/${c.sub}` : `${store}/${c.sub}`;
        menuStore = store;
        menuBinds = stock.map((c) => c.sub).sort();
        // Folders left empty by the move.
        for (let i = data.length - 1; i >= 0; i--) {
          const d = data[i];
          if (d.type === 'dir' && (d.path === 'resources' || d.path.startsWith('resources/') || d.path.startsWith('usr/share/clover-ui')) && !data.some((x) => x.type !== 'dir' && x.path.startsWith(d.path + '/'))) data.splice(i, 1);
        }
        for (const d of data) if (d.type === 'dir' && (d.path === 'resources' || d.path.startsWith('resources/'))) d.path = `${store}/${d.path}`;
      }
    } else if (rootN && fam === 'nes' && fresh.some((c) => c.root)) {
      fixes.push({ n, applied: on, text: `${where}Put them in the NES menu's folder, /usr/share/clover-ui/resources/` });
      if (on) for (const e of data) if (e.path === 'resources' || e.path.startsWith('resources/')) e.path = `usr/share/clover-ui/${e.path}`;
    } else if (rootN) {
      review(`${where}Check where they belong`);
    }
  }
  for (const e of data) if (e.type === 'file' && !e.path.includes('/')) review(`/${e.path}: a file at the top of the hmod, so it's installed in the console's root folder; check it belongs there`);

  // Menu paths, against the console path database.
  const ui = uiCheck({ data, preinit, id, fixSel, ok, review, fixes });

  // Refused paths, and files other mods tend to cover.
  for (const e of data) {
    const r = REFUSED.find(([re]) => re.test(e.path));
    if (r && e.type !== 'dir') error(`/${e.path}: ${r[1]}`);
    else if (COVERED.test(e.path) && e.type !== 'dir' && e.path.includes('/') && !ui.storage.has(e.path) && !e.path.startsWith(`usr/share/${id}/`) && !e.path.startsWith(`usr/share/themes/`)) review(`/${e.path}: other mods (or hakchi's font fix) sometimes bind-mount over this file; on such a console the installer refuses it`);
  }

  // Console.
  let consoleField = opts.console;
  const bindTypes = menuBinds.length ? PATHS.uiTypes().filter((t) => menuBinds.every((x) => PATHS.checkUiPathFor(t, x).status === 'known')) : null;
  if (consoleField) ok(`Console ${consoleField} (given)`);
  else if (bindTypes && bindTypes.length) {
    consoleField = consoleList(bindTypes).join(', ');
    review(`Console ${consoleField}: the consoles whose menu has every file it replaces; confirm it, or convert again with --console`);
  }
  else if (ui.consoles && ui.consoles.length) {
    consoleField = consoleList(ui.consoles).join(', ');
    review(`Console ${consoleField}: the consoles where the menu paths it uses exist${ui.note ? ` (${ui.note})` : ''}; confirm it, or convert again with --console`);
  } else {
    if (ui.consoles) review(`no console has every menu path it uses${ui.note ? ` (${ui.note})` : ''}`);
    const hints = new Set();
    for (const e of data) for (const [re, c] of CONSOLE_HINTS) if (re.test(e.path)) hints.add(c);
    consoleField = hints.size ? [...hints].join(', ') : 'all';
    review(`Console ${consoleField}: ${hints.size ? 'guessed from the folders it installs into' : 'nothing in the hmod says which consoles it is for'}; confirm it, or convert again with --console`);
  }

  // Programs: classic-armv7 needs glibc 2.22 at most.
  const elves = data.filter((e) => e.type === 'file' && e.data && e.data.length > 4 && e.data.readUInt32BE(0) === 0x7f454c46);
  const arch = elves.length ? 'classic-armv7' : 'all';
  if (elves.length) review(`Architecture classic-armv7: ${elves.length} program/library file(s) (${elves.slice(0, 3).map((e) => '/' + e.path).join(', ')}${elves.length > 3 ? ', …' : ''}); check they run with glibc 2.22, the oldest console's`);
  else ok('Architecture all (no programs or libraries)');

  // Boot hooks from preinit scripts, in hakchi's order.
  const hooks = [];
  preinit.sort((a, b) => a.name.localeCompare(b.name));
  // b????_* scripts are function libraries: hakchi's script_init sources every
  // /etc/preinit.d/b????_* in each hakchi command (hakchi, chmenu, …) and in boot
  // hooks, so they stay there as files. Only p????_* scripts run as boot hooks.
  for (const s of preinit.filter((x) => /^b/i.test(x.name))) {
    data.push({ path: `etc/preinit.d/${s.name}`, type: 'file', data: Buffer.from(s.data.toString('utf8').replace(/\r\n/g, '\n')), mode: 0o644 });
    ok(`etc/preinit.d/${s.name} stays in /etc/preinit.d: hakchi loads b-scripts as functions in every hakchi command and in boot hooks`);
  }
  const runners = preinit.filter((x) => !/^b/i.test(x.name));
  preinit.length = 0;
  preinit.push(...runners);
  preinit.forEach((s, i) => {
    const nn = String(Math.min(50 + i, 89)).padStart(2, '0');
    const name = `etc/console/boot.d/${nn}-${id}${preinit.length > 1 ? '-' + s.name.replace(/^[bp][0-9a-fA-F]{4}_/, '') : ''}`;
    const text = s.data.toString('utf8').replace(/\r\n/g, '\n');
    hooks.push({ path: name, data: Buffer.from(hookWrapper('preinit script', `etc/preinit.d/${s.name}`, text, plan && plan.understood ? plan.cfg : [], ui.needsPaths && /\$CONSOLE_UI/.test(text), !!(ui.themeStore && text.includes(`/${ui.themeStore}`)))), mode: 0o755 });
    review(`etc/preinit.d/${s.name} became the boot hook /${name}. It now runs at boot from console-base instead of in hakchi's preinit: check anything that had to happen earlier, and any use of $mountpoint`);
  });

  if (menuBinds.length) {
    const nn = String(Math.min(50 + hooks.length, 89)).padStart(2, '0');
    const name = `etc/console/boot.d/${nn}-${id}-menu`;
    hooks.push({ path: name, mode: 0o755, data: Buffer.from(`#!/bin/sh
# Made by "cpkg-installer convert" for ${id}: bind-mounts the package's files over
# the menu's own at boot, so removing the package brings the originals back.
case "$1" in start|"") ;; *) exit 0 ;; esac
${THEME_MANAGER_CHECK}. /usr/lib/console/paths
[ -n "$CONSOLE_UI" ] || exit 0
store=/${menuStore}
for f in \\
${menuBinds.map((x) => `  ${x}`).join(' \\\n')}; do
  [ -f "$store/$f" ] && [ -e "$CONSOLE_UI/$f" ] || continue
  mount -o bind "$store/$f" "$CONSOLE_UI/$f"
done
`) });
    ok(`/${name}: bind-mounts ${menuBinds.length} file(s) over the menu's own at boot`);
  }

  if (plan && plan.understood && plan.cfg.length) {
    if (hooks.length) ok(`hakchi setting(s) ${plan.cfg.join(', ')} from the install script are set at the start of the boot hook`);
    else review(`the install script sets ${plan.cfg.join(', ')}, but nothing in the package reads ${plan.cfg.length > 1 ? 'them' : 'it'}; left out`);
  }

  // install / uninstall / transfer: kept for the author; reviewed unless understood above.
  const kept = {};
  if (generatedPreinst) kept.preinst = generatedPreinst;
  if (plan && plan.understood && plan.keeps.length) {
    const inPkg = plan.keeps.filter((k) => data.some((e) => e.path === k && e.type === 'file'));
    const notInPkg = plan.keeps.filter((k) => !inPkg.includes(k));
    plan.conffiles.push(...inPkg);
    if (notInPkg.length) ok(`${notInPkg.map((k) => `/${k}`).join(', ')}: settings the install script kept across reinstalls; they aren't in the package, and opkg never touches files it doesn't own, so they stay as they are`);
  }
  if (plan && plan.understood && plan.conffiles.length) {
    const have = plan.conffiles.filter((c) => data.some((e) => e.path === c && e.type === 'file'));
    if (have.length) {
      kept.conffiles = have.map((c) => `/${c}`).join('\n') + '\n';
      ok(`CONTROL/conffiles: ${have.map((c) => `/${c}`).join(', ')} (the install script kept an existing copy; opkg keeps an edited one on upgrades, and the installer keeps one already on the console)`);
    }
  }
  if (plan && plan.understood && plan.appends.length) {
    const q1 = (x) => `'${x.replace(/'/g, `'\\''`)}'`;
    kept.postinst = `#!/bin/sh
# Generated by "cpkg-installer convert" from the hmod's install script: lines this
# package adds to files it shares with others.
${plan.appends.map((a) => `grep -qxF ${q1(a.line)} /${a.file} 2>/dev/null || echo ${q1(a.line)} >> /${a.file}`).join('\n')}
exit 0
`;
    kept.prerm = `#!/bin/sh
# Generated by "cpkg-installer convert": takes those lines out again.
${plan.appends.map((a) => `[ -f /${a.file} ] && grep -vxF ${q1(a.line)} /${a.file} > /${a.file}.tmp && cat /${a.file}.tmp > /${a.file}; rm -f /${a.file}.tmp`).join('\n')}
exit 0
`;
    ok(`postinst/prerm: add and remove ${plan.appends.map((a) => `a line in /${a.file}`).join(', ')} (a file other packages may use too)`);
  }
  // Files for the console's own data folder (/var/lib/clover: saves and game
  // flags, like the Star Fox 2 unlock) are the player's once there. The package
  // doesn't own them: it keeps a copy and its postinst puts it in place only when
  // the file is missing; nothing ever removes it (removing an unlock flag could
  // lock the game again).
  const seeds = data.filter((e) => /^var\/lib\/clover\//.test(e.path) && e.type === 'file');
  if (seeds.length) {
    const q1 = (x) => `'${x.replace(/'/g, `'\\''`)}'`;
    const lines = [];
    for (const e of seeds) {
      const dst = `/${e.path}`;
      e.path = `usr/lib/${id}/defaults/${e.path}`;
      lines.push(`[ -e ${q1(dst)} ] || { mkdir -p ${q1(path.posix.dirname(dst))} && cp -p ${q1('/' + e.path)} ${q1(dst)}; }`);
    }
    const body = `# Files for the console's data folder (saves, game flags): put in place only\n# when missing, never removed.\n${lines.join('\n')}\n`;
    kept.postinst = kept.postinst
      ? kept.postinst.replace(/\nexit 0\n$/, `\n${body}exit 0\n`)
      : `#!/bin/sh\n# Generated by "cpkg-installer convert".\n${body}exit 0\n`;
    ok(`${seeds.map((e) => `/${e.path.replace(`usr/lib/${id}/defaults/`, '')}`).join(', ')}: the console's data folder (saves, game flags); the postinst puts ${seeds.length > 1 ? 'them' : 'it'} in place only when missing (a copy stays in /usr/lib/${id}/defaults/), and nothing removes ${seeds.length > 1 ? 'them' : 'it'}`);
  }
  const uninstallPlan = scripts.uninstall ? readUninstall(scripts.uninstall.data.toString('utf8')) : null;
  if (uninstallPlan && uninstallPlan.ok) {
    const own = new Set(data.map((e) => e.path));
    // Only run-time data (under /var or /usr/var), never hakchi's, the system's,
    // or the menu's files.
    // …or files inside a folder of the package's own: /etc/<name>, /usr/share/<name>
    // or /usr/lib/<name>, never one it shares with the system, the menu or other mods.
    const folderOf = (f) => (f.match(/^(etc\/[^/]+|usr\/(?:share|lib)\/[^/]+)\/./) || [])[1];
    const ownDirs = new Set(data.map((e) => folderOf(e.path)).filter((d) => d
      && !/^(usr\/share\/(ui|clover-ui|games|themes|fonts|music_menu|locale|zoneinfo|terminfo|udhcpc)|etc\/(init\.d|preinit\.d|console|clover|libretro|udev|network|ssl|dropbear|profile\.d))$/.test(d)));
    const runtime = (r) => (/^(usr\/)?var\//.test(r) && !/^var\/(lib\/(hakchi|clover|opkg|packages|cpkg-installer)|games|saves|content)(\/|$)/.test(r) && r.split('/').length >= 3)
      || ownDirs.has(folderOf(r));
    const extra = uninstallPlan.removes.filter((r) => r && runtime(r) && !own.has(r) && !data.some((e) => e.path.startsWith(r + '/')));
    if (extra.length) {
      kept.postrm = `#!/bin/sh
# Generated by "cpkg-installer convert" from the hmod's uninstall script: files the
# mod made while running (not in the package), removed with it.
${extra.map((r) => `rm -rf '/${r}'`).join('\n')}
exit 0
`;
      ok(`postrm: removes ${extra.map((r) => `/${r}`).join(', ')} (made by the mod while running; the uninstall script removed ${extra.length > 1 ? 'them' : 'it'})`);
    }
  }
  for (const [n, e] of Object.entries(scripts)) {
    const text = e.data.toString('utf8').replace(/\r\n/g, '\n');
    kept[`hmod-${n}.orig`] = text;
    const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    if (n === 'install' && plan && plan.understood) continue;
    if (n === 'install' && plan && plan.unknown.length) review(`install script lines the converter doesn't understand: ${plan.unknown.slice(0, 3).join(' / ')}${plan.unknown.length > 3 ? ' / …' : ''}`);
    if (n === 'uninstall' && lines.every((l) => l === 'no-uninstall')) { ok('uninstall only says no-uninstall; opkg removes the files itself'); continue; }
    if (n === 'uninstall' && simpleUninstall(text)) { ok(`uninstall only removed the hmod's files and settings; opkg removes the files itself${kept.postrm ? ', and the generated postrm the ones the mod made' : ''}`); continue; }
    if (n === 'uninstall' && uninstallPlan && uninstallPlan.ok && plan && plan.understood
      && uninstallPlan.lineDeletes.every((d) => plan.appends.some((a) => a.file === d.file && a.line === d.line))) {
      ok('uninstall removed the hmod\'s files and the lines its install script added; the generated prerm and postrm do that now');
      continue;
    }
    const what = n === 'install' ? 'ran when the hmod was installed (non-zero meant "I copied the files myself")'
      : n === 'transfer' ? 'ran when the hmod was installed, usually to put files on the drive'
        : 'ran before hakchi removed the hmod\'s files';
    review(`the hmod's ${n} script ${what}. It isn't converted: it's kept as CONTROL/hmod-${n}.orig. If it's still needed, turn it into ${n === 'uninstall' ? 'a prerm' : 'a preinst or postinst'} script, or a content package for drive files. It does: ${lines.slice(0, 4).join(' / ')}${lines.length > 4 ? ' / …' : ''}`);
  }

  // Covers: the files of the system it lays its own over (checked by the installer
  // against other packages and against what's mounted there already).
  const covers = [...new Set([...(ui.covers || []), ...menuBinds.map((x) => `$CONSOLE_UI/${x}`)])].sort();
  if (covers.length) ok(`Covers: ${covers.length} file(s) it lays its own over (${covers.slice(0, 2).join(', ')}${covers.length > 2 ? ', …' : ''}); the installer refuses it next to another package covering the same files, unless a theme manager applies the themes`);
  if (ui.themeStore || menuStore) ok(`its files are in /${ui.themeStore || menuStore}/, Theme Selector's layout: with Theme Selector installed, the boot hook does nothing and the theme is picked in Theme Selector`);

  // Restart.
  let restart = 'none';
  if (hooks.length) restart = 'console';
  else if (data.some((e) => /^usr\/share\/(ui|clover-ui)\//.test(e.path) || /^etc\/(clover|libretro\/.*\.cfg$)/.test(e.path))) restart = 'ui';
  ok(`Restart ${restart}${hooks.length ? ' (boot hooks only run at boot)' : ''}`);

  // Description, homepage, maintainer, license.
  const name = front.Name || base;
  // The first real paragraph of the readme: no headings, pictures, bare links or lists.
  const text = body
    .replace(/\r\n/g, '\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .map((p) => p.split('\n').filter((l) => !/^\s*([-=_*]\s*){3,}$/.test(l)).join('\n').trim())
    .filter((p) => p && !/^#/.test(p) && !/^[-*+] /.test(p) && !/^\d+\. /.test(p))
    .map((p) => p.replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim())
    .filter((p) => p && p.toLowerCase() !== name.toLowerCase() && !/^https?:\/\/\S+$/.test(p));
  const long = (opts.description || text[0] || '').slice(0, 300);
  if (opts.description) ok('Description (given)');
  else if (!text[0]) missing.push('description');
  const found = (body.match(/https?:\/\/[^\s)\]]+/g) || []).find((u) => !/\.(png|jpe?g|gif|webp)(\?|$)/i.test(u));
  const homepage = opts.homepage || found;
  if (opts.homepage) ok(`Homepage ${homepage} (given)`);
  else if (homepage) review(`Homepage ${homepage}: the first link in the readme; check it`);
  else missing.push('homepage');
  const maintainer = opts.maintainer || `${front.Creator || 'Unknown'} <unknown@example.invalid>`;
  if (!opts.maintainer) { review('Maintainer has no contact address; convert again with --maintainer "Name <address>"'); missing.push('maintainer'); }
  if (opts.license) ok(`License ${opts.license} (given)`);
  else { review('no License: add one (an SPDX name such as MIT or GPL-2.0-only) to CONTROL/control and CONTROL/readme.md, or convert again with --license'); missing.push('license'); }

  const deps = {};
  if (ui.needsPaths || menuBinds.length) { deps.Depends = `console-base (>= ${require('./base').BASE_VERSION})`; ok(`Depends ${deps.Depends}, for /usr/lib/console/paths`); }
  for (const f of ['Depends', 'Conflicts']) {
    if (front[f]) { deps[f] = deps[f] ? `${deps[f]}, ${front[f]}` : front[f]; review(`${f}: ${front[f]} copied from the readme; change the names to Package IDs`); }
  }

  // Options Menu and its add-ons: the menu provides "options-menu", and an add-on
  // (Category "Options Menu - …", or files in /etc/options_menu) depends on it, so
  // the menu can't be removed from under them, and installing an add-on brings it.
  const omMain = /^options menu$/i.test(cat.trim());
  const omAddon = !omMain && (/^options menu\s*-/i.test(cat.trim()) || data.some((e) => /^etc\/options_menu\//.test(e.path)));
  if (omMain) { deps.Provides = 'options-menu'; ok('Provides options-menu (the Options Menu itself; its add-ons depend on it)'); }
  if (omAddon) { deps.Depends = deps.Depends ? `${deps.Depends}, options-menu` : 'options-menu'; ok('Depends options-menu (an Options Menu add-on)'); }

  const control = {
    Package: id,
    Version: version,
    Architecture: arch,
    Maintainer: maintainer,
    Description: `${name}${long ? '\n' + wrap(long, 72).join('\n') : ''}\nConverted from the ${base}.hmod hmod.`,
    Section: section,
    ...deps,
    Console: consoleField,
    ...(homepage ? { Homepage: homepage } : {}),
    ...(opts.license ? { License: opts.license } : {}),
    ...(covers.length ? { Covers: covers.join(', ') } : {}),
    Restart: restart,
    'Display-Name': name,
    ...(front.Creator ? { Creator: front.Creator } : {}),
  };

  // Write the package folder.
  const outDir = path.resolve(opts.out || '.');
  const dir = path.join(outDir, id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'CONTROL'), { recursive: true });
  const { controlText } = require('./cpkg');
  fs.writeFileSync(path.join(dir, 'CONTROL', 'control'), controlText(control));
  for (const [n, t] of Object.entries(kept)) fs.writeFileSync(path.join(dir, 'CONTROL', n), t);
  // The readme: the hmod's own text, with its front matter completed (unknown
  // fields blank); made from scratch when the hmod has none.
  const extra = Object.fromEntries(Object.entries(readFront).filter(([k]) => !P.README_FIELDS.includes(k)));
  const readmeBody = body.trim() ? body : (long ? `${long}\n` : '');
  fs.writeFileSync(path.join(dir, 'CONTROL', 'readme.md'), P.readmeText({
    Name: front.Name || '', Creator: front.Creator || '', Category: front.Category || '', Version: version,
    Console: consoleField === 'all' ? '' : consoleField, License: opts.license || '', Homepage: homepage || '', ...extra,
  }, readmeBody));
  ok(readmeEntry ? `CONTROL/readme.md: the hmod's ${readmeEntry.path}, with its front matter completed` : 'CONTROL/readme.md: made for it (the hmod has no readme); unknown fields are blank');
  const links = [];
  const execPaths = [];
  for (const e of [...data, ...hooks]) {
    const full = path.join(dir, e.path);
    if (e.type === 'dir') { fs.mkdirSync(full, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (e.type === 'symlink') {
      // Windows can't make links without Developer Mode: keep them in CONTROL/symlinks.
      try { fs.symlinkSync(e.link, full); } catch { links.push(`${e.path} -> ${e.link}`); }
      continue;
    }
    if (e.type && e.type !== 'file') { error(`/${e.path}: ${e.type} entries can't go in a package`); continue; }
    const isText = e.data && !e.data.includes(0) && /\r\n/.test(e.data.toString('latin1'));
    const script = isText && /^#!/.test(e.data.toString('latin1'));
    fs.writeFileSync(full, script ? lf(e.data) : e.data);
    if (script) ok(`/${e.path}: Windows line endings changed to Unix ones`);
    const exec = EXEC_DIRS.test(e.path) || e.mode & 0o111;
    fs.chmodSync(full, exec ? 0o755 : 0o644);
    if (exec) execPaths.push(e.path);
  }
  // git drops empty folders: build reads them back from CONTROL/dirs.
  const emptyDirs = data.filter((e) => e.type === 'dir' && !fs.readdirSync(path.join(dir, e.path)).length).map((e) => e.path.replace(/\/+$/, ''));
  if (emptyDirs.length) fs.writeFileSync(path.join(dir, 'CONTROL', 'dirs'), emptyDirs.sort().join('\n') + '\n');
  // Windows drops execute bits: build reads them back from CONTROL/modes.
  if (execPaths.length) fs.writeFileSync(path.join(dir, 'CONTROL', 'modes'), execPaths.sort().join('\n') + '\n');
  if (links.length) {
    fs.writeFileSync(path.join(dir, 'CONTROL', 'symlinks'), links.join('\n') + '\n');
    ok(`${links.length} link(s) kept in CONTROL/symlinks (this PC can't make links; build turns them back into links)`);
  }
  for (const f of fixes) report.push({ level: 'fix', text: `${f.n}${f.applied ? ' (made)' : ''}: ${f.text}` });
  return { dir, control, report, fixes, missing };
}

function wrap(text, width) {
  const out = [];
  let line = '';
  for (const w of text.split(' ')) {
    if ((line + ' ' + w).trim().length > width) { out.push(line.trim()); line = w; } else line += ' ' + w;
  }
  if (line.trim()) out.push(line.trim());
  return out;
}

function reportText(input, result) {
  const label = { ok: 'ok    ', review: 'REVIEW', error: 'ERROR ', fix: 'FIX' };
  const open = (result.fixes || []).filter((f) => !f.applied);
  const made = (result.fixes || []).filter((f) => f.applied);
  return [
    `Converted ${path.basename(input)} into ${result.dir}`,
    '',
    ...result.report.map((r) => `${label[r.level]}${r.level === 'fix' ? ' ' : '  '}${r.text}`),
    '',
    `${result.report.filter((r) => r.level === 'review').length} thing(s) to review, ${result.report.filter((r) => r.level === 'error').length} error(s), ${open.length} fix(es) proposed${made.length ? `, ${made.length} made` : ''}.`,
    ...(open.length ? [`To make fixes, convert again with --fix ${open.map((f) => f.n).join(',')} (or --fix all).`] : []),
  ].join('\n');
}

module.exports = { convert, reportText, parseReadme, readHmod, scriptUiRefs };
