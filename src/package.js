'use strict';
// Reading, checking and building .cpkg packages, following the package format
// spec (draft 1): control fields, package names, architectures, the Console
// field, content packages and Data-Paths.

const fs = require('fs');
const path = require('path');
const { untar, gunzip, unar, tar, gzip, ar } = require('./archive');
const { controlText } = require('./cpkg');

const ARCHES = ['all', 'classic-armv7'];
const SECTIONS = ['cores', 'emulators', 'themes', 'ui', 'tools', 'system', 'content', 'games'];
const RESTARTS = ['none', 'ui', 'console'];
// CommunityPKG: an opkg package (the .ipk format) under this project's own
// extension. .ipk files, including ones made before 0.34.0, are read too.
const EXT = '.cpkg';
const PKG_FILE = /\.(cpkg|ipk)$/i;

/** The package files in a folder, sorted; a .cpkg hides an .ipk of the same name. */
function packageFiles(dir) {
  const all = fs.readdirSync(dir).filter((f) => PKG_FILE.test(f)).sort();
  const stem = (f) => f.replace(PKG_FILE, '').toLowerCase();
  const own = new Set(all.filter((f) => /\.cpkg$/i.test(f)).map(stem));
  return all.filter((f) => /\.cpkg$/i.test(f) || !own.has(stem(f)));
}

const SCRIPTS = ['preinst', 'postinst', 'prerm', 'postrm'];

// Console types (hakchi's names) and the family each belongs to.
const CONSOLE_TYPES = {
  'nes-usa': 'nes', 'nes-eur': 'nes', 'nes-jpn': 'nes', 'hvcj-jpn': 'nes',
  'snes-usa': 'snes', 'snes-eur': 'snes', 'snes-jpn': 'snes',
  'md-usa': 'md', 'md-eur': 'md', 'md-jpn': 'md', 'md-asia': 'md',
};
const FAMILIES = ['nes', 'snes', 'md'];

/** Parse control text into an ordered object; continuation lines are joined with "\n". */
function parseControl(text) {
  const fields = {};
  let last = null;
  for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s/.test(line) && last) {
      const v = line.replace(/^\s/, '');
      fields[last] += '\n' + (v === '.' ? '' : v);
    } else {
      const m = line.match(/^([A-Za-z0-9][A-Za-z0-9-]*):\s?(.*)$/);
      if (m) { last = m[1]; fields[last] = m[2]; }
    }
  }
  return fields;
}

/** Split a dependency field ("a (>= 1), b | c") into names. */
function depNames(value) {
  return String(value || '')
    .split(',')
    .flatMap((alt) => alt.split('|'))
    .map((d) => d.trim().split(/[\s(]/)[0])
    .filter(Boolean);
}

/** Read a .cpkg file (Buffer) into { control, controlFiles, data, problems }. */
function readCpkg(buf, fileName = 'package') {
  const problems = [];
  let members;
  try {
    members = unar(buf);
  } catch (e) {
    // opkg also accepts a gzipped tar as a .cpkg; this spec doesn't.
    throw new Error(`${fileName}: ${e.message}`);
  }
  const names = members.map((m) => m.name);
  const want = ['debian-binary', 'control.tar.gz', 'data.tar.gz'];
  if (names.join(',') !== want.join(',')) {
    const comp = names.find((n) => /\.(xz|bz2|zst|lzma)$/.test(n));
    problems.push({
      level: 'error',
      text: comp
        ? `${fileName} is compressed with ${comp.split('.').pop()}; the console's opkg reads gzip only`
        : `${fileName} must hold debian-binary, control.tar.gz and data.tar.gz in that order (it holds ${names.join(', ')})`,
    });
  }
  const get = (n) => members.find((m) => m.name === n);
  if (!get('control.tar.gz') || !get('data.tar.gz')) {
    return { control: {}, controlFiles: {}, data: [], problems, size: buf.length };
  }
  const controlEntries = untar(gunzip(get('control.tar.gz').data));
  const controlFiles = {};
  for (const e of controlEntries) if (e.type === 'file') controlFiles[e.path] = e.data;
  if (!controlFiles.control) throw new Error(`${fileName}: control.tar.gz has no control file`);
  const control = parseControl(controlFiles.control.toString('utf8'));
  const data = untar(gunzip(get('data.tar.gz').data));
  return { control, controlFiles, data, problems, size: buf.length };
}

/** True for a content package (spec: Section content). */
function isContent(control) {
  return (control.Section || '').trim() === 'content';
}

/**
 * Checks that don't need a console: names, fields, archive entries.
 * Returns [{ level: 'error'|'warning', text }].
 */
function checkPackage(pkg) {
  const c = pkg.control;
  const out = [...(pkg.problems || [])];
  const err = (text) => out.push({ level: 'error', text });
  const warn = (text) => out.push({ level: 'warning', text });
  const name = c.Package || '';

  for (const f of ['Package', 'Version', 'Architecture', 'Description']) if (!c[f]) err(`no ${f} field`);
  if (name && !/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(name)) err(`Package "${name}" may use only lowercase letters, digits, hyphens and dots`);
  else if (name && !name.includes('.') && !name.startsWith('console-')) warn(`Package "${name}" has no namespace (expected author.name); names without a dot are reserved for the console base`);
  if (c.Version && !/^(\d+:)?[0-9][A-Za-z0-9.+~-]*$/.test(c.Version)) err(`Version "${c.Version}" doesn't follow Debian version rules`);
  if (c.Architecture && !ARCHES.includes(c.Architecture)) err(`Architecture "${c.Architecture}" must be all or classic-armv7`);
  for (const f of ['Maintainer', 'Section', 'License', 'Console']) if (!c[f]) warn(`no ${f} field`);
  if (name.startsWith('unknown.')) warn(`Package "${name}" is in the "unknown" namespace: its author isn't known`);
  if (pkg.controlFiles && !isContent(c) && !Object.keys(pkg.controlFiles).some((k) => k.replace(/^\.\//, '') === 'readme.md')) warn('no readme (CONTROL/readme.md); build adds one made from the control fields');
  if (c.Section && !SECTIONS.includes(c.Section)) warn(`Section "${c.Section}" isn't one of ${SECTIONS.join(', ')}`);
  if (c.Restart && !RESTARTS.includes(c.Restart)) err(`Restart "${c.Restart}" must be none, ui or console`);
  if (c['Install-Location'] && c['Install-Location'] !== 'internal') err('Install-Location may only be internal');
  if (c.Console) {
    for (const v of c.Console.split(',').map((s) => s.trim())) {
      if (v !== 'all' && !CONSOLE_TYPES[v] && !FAMILIES.includes(v)) err(`Console "${v}" is not a console type or family`);
    }
  }

  const content = isContent(c);
  for (const e of pkg.data || []) {
    const p = '/' + e.path;
    if (e.path.split('/').includes('..')) { err(`${p}: ".." in a path`); continue; }
    if (['hardlink', 'char', 'block', 'fifo'].includes(e.type) || e.type.startsWith('unknown')) err(`${p}: ${e.type} entries are not allowed`);
    if (e.type !== 'symlink' && e.mode & 0o6000) err(`${p}: setuid and setgid bits are not allowed`);
    if (content) {
      if (e.type === 'symlink') err(`${p}: content packages can't hold links (FAT32 and NTFS drives can't store them)`);
      const prefix = `content/${name}`;
      if (e.path !== 'content' && e.path !== prefix && !e.path.startsWith(prefix + '/')) err(`${p}: content packages may only hold files under /${prefix}/`);
    }
  }
  if (content) {
    for (const s of SCRIPTS) if (pkg.controlFiles?.[s]) err(`content packages can't have a ${s} script`);
  }
  for (const s of SCRIPTS) {
    const body = pkg.controlFiles?.[s];
    if (body && /\r\n/.test(body.toString('latin1'))) err(`${s} has Windows (CRLF) line endings; /bin/sh would fail`);
  }
  return out;
}

/** The files and links a package installs (no folders), as absolute paths. */
function installedPaths(pkg) {
  return (pkg.data || []).filter((e) => e.type !== 'dir').map((e) => '/' + e.path);
}

/** "Console: nes, snes-usa" -> "console-family-nes | console-snes-usa" (or '' for all). */
function consoleDepends(consoleField) {
  const parts = String(consoleField || 'all').split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.includes('all')) return '';
  return parts.map((p) => (FAMILIES.includes(p) ? `console-family-${p}` : `console-${p}`)).join(' | ');
}

function addDepends(control, dep) {
  if (!dep) return control;
  const existing = control.Depends ? depNames(control.Depends) : [];
  if (depNames(dep).every((d) => existing.includes(d))) return control;
  return { ...control, Depends: control.Depends ? `${control.Depends}, ${dep}` : dep };
}

// ---- Building ---------------------------------------------------------------

function walk(dir, rel = '') {
  const out = [];
  for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    const full = path.join(dir, r);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) out.push({ path: r, link: fs.readlinkSync(full) });
    else if (st.isDirectory()) {
      const inside = walk(dir, r);
      out.push(...(inside.length ? inside : [{ path: r, dir: true }])); // empty folders are kept too
    }
    else if (st.isFile()) out.push({ path: r, data: fs.readFileSync(full), mode: st.mode & 0o777 });
  }
  return out;
}

const EXEC_DIRS = /^(bin|sbin|usr\/bin|usr\/sbin|usr\/lib\/console|etc\/init\.d|etc\/console\/boot\.d)\//;

/** Make one .cpkg from a control object, control files and data entries. */
function makeCpkg(control, controlFiles, entries) {
  const size = Math.ceil(entries.reduce((n, e) => n + (e.data ? e.data.length : 0), 0) / 1024);
  const ctl = { ...control, 'Installed-Size': String(size) };
  const ctlEntries = [{ path: 'control', data: controlText(ctl), mode: 0o644 }];
  for (const [n, body] of Object.entries(controlFiles)) {
    ctlEntries.push({ path: n, data: body, mode: SCRIPTS.includes(n) ? 0o755 : 0o644 });
  }
  const cpkg = ar([
    { name: 'debian-binary', data: '2.0\n' },
    { name: 'control.tar.gz', data: gzip(tar(ctlEntries)) },
    { name: 'data.tar.gz', data: gzip(tar(entries)) },
  ]);
  return { control: ctl, cpkg, fileName: `${ctl.Package}_${ctl.Version}_${ctl.Architecture}${EXT}` };
}

// Every package carries a readme in Hakchi2 CE's style (front matter, then text)
// as CONTROL/readme.md; opkg keeps it on the console as info/<Package>.readme.md.
// Unknown fields stay blank.
const README_FIELDS = ['Name', 'Creator', 'Category', 'Version', 'Console', 'License', 'Homepage'];

function readmeText(fields, body = '') {
  const keys = [...README_FIELDS, ...Object.keys(fields).filter((k) => !README_FIELDS.includes(k))];
  const lines = keys.map((k) => `${k}: ${fields[k] == null ? '' : String(fields[k]).replace(/\s*\n\s*/g, ' ')}`.trimEnd());
  const text = String(body || '').trim();
  return `---\n${lines.join('\n')}\n---\n${text ? `\n${text}\n` : ''}`;
}

/** A readme made from a package's control fields. */
function readmeFromControl(c) {
  const desc = String(c.Description || '').split('\n');
  return readmeText({
    Name: c['Display-Name'] || '', Creator: c.Creator || '', Category: c.Section || '',
    Version: c.Version || '1.0.0', Console: c.Console || '', License: c.License || '', Homepage: c.Homepage || '',
  }, desc.slice(1).join('\n').trim() || desc[0]);
}

/**
 * Build packages from a folder: CONTROL/control (+ preinst, postinst, prerm,
 * postrm, conffiles) and every other file as the package's data.
 * Applies the Console field and splits Data-Paths into a content package.
 * Returns [{ control, cpkg, fileName }] (one or two packages).
 */
function buildFolder(dir, opts = {}) {
  const ctlDir = path.join(dir, 'CONTROL');
  const ctlPath = path.join(ctlDir, 'control');
  if (!fs.existsSync(ctlPath)) throw new Error(`${dir} has no CONTROL/control file`);
  const control = parseControl(fs.readFileSync(ctlPath, 'utf8'));
  // A local build of a package a repository also has: "~local" sorts just below
  // the same version, and marks it as a local build.
  let localVersion = false;
  if (opts.localNames && opts.localNames.has(control.Package) && control.Version && !/~local/.test(control.Version)) {
    control.Version = `${control.Version}~local`;
    localVersion = true;
  }
  const controlFiles = {};
  for (const n of [...SCRIPTS, 'conffiles']) {
    const f = path.join(ctlDir, n);
    if (fs.existsSync(f)) {
      let body = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
      if (SCRIPTS.includes(n) && !body.startsWith('#!')) body = `#!/bin/sh\n${body}`;
      controlFiles[n] = body;
    }
  }
  // The readme: made from the control fields if the folder has none (and saved
  // there, to edit).
  const readmePath = path.join(ctlDir, 'readme.md');
  let addedReadme = false;
  if (!fs.existsSync(readmePath)) {
    fs.writeFileSync(readmePath, readmeFromControl(control));
    addedReadme = true;
  }
  controlFiles['readme.md'] = fs.readFileSync(readmePath, 'utf8').replace(/\r\n/g, '\n');
  let entries = walk(dir).filter((e) => e.path !== 'CONTROL' && !e.path.startsWith('CONTROL/'));
  // Links kept as text (on a PC that can't make them, such as Windows without
  // Developer Mode): CONTROL/symlinks, one "path -> target" per line.
  const linksFile = path.join(ctlDir, 'symlinks');
  if (fs.existsSync(linksFile)) {
    for (const line of fs.readFileSync(linksFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(.+?)\s+->\s+(.+?)\s*$/);
      if (!m) continue;
      const p = m[1].replace(/^\/+/, '');
      entries = entries.filter((e) => e.path !== p);
      entries.push({ path: p, link: m[2] });
    }
  }
  // Empty folders, which git doesn't store (a package folder kept in a
  // repository): CONTROL/dirs, one path per line.
  const dirsFile = path.join(ctlDir, 'dirs');
  if (fs.existsSync(dirsFile)) {
    for (const line of fs.readFileSync(dirsFile, 'utf8').split(/\r?\n/)) {
      const p = line.trim().replace(/^\/+|\/+$/g, '');
      if (p && !entries.some((e) => e.path === p || e.path.startsWith(p + '/'))) entries.push({ path: p, dir: true });
    }
  }
  // Windows keeps no execute bits, so a folder made or copied there loses them:
  // CONTROL/modes lists the executables (one path per line, written by convert),
  // and programs and scripts are recognised by their first bytes as well.
  const modesFile = path.join(ctlDir, 'modes');
  const execs = new Set(fs.existsSync(modesFile)
    ? fs.readFileSync(modesFile, 'utf8').split(/\r?\n/).map((l) => l.trim().replace(/^\/+/, '')).filter(Boolean) : []);
  const looksExec = (d) => d && d.length >= 4 && (d[0] === 0x7f && d[1] === 0x45 && d[2] === 0x4c && d[3] === 0x46 || d[0] === 0x23 && d[1] === 0x21);
  entries = entries.map((e) => (e.link || e.dir || !(EXEC_DIRS.test(e.path) || execs.has(e.path) || looksExec(e.data)) ? e : { ...e, mode: e.mode | 0o755 }));

  const dataPaths = String(control['Data-Paths'] || '').split('\n').map((s) => s.trim()).filter(Boolean);
  delete control['Data-Paths'];
  let main = { ...control };
  main = addDepends(main, consoleDepends(control.Console));
  const out = [];

  if (dataPaths.length) {
    const cname = `${control.Package}-content`;
    const moved = [];
    for (const dp of dataPaths) {
      const rel = dp.replace(/^\/+/, '').replace(/\/+$/, '');
      const inside = entries.filter((e) => e.path === rel || e.path.startsWith(rel + '/'));
      if (!inside.length) throw new Error(`Data-Paths: ${dp} has no files in ${dir}`);
      if (inside.some((e) => e.link)) throw new Error(`Data-Paths: ${dp} holds links; content can only be plain files`);
      for (const e of inside) moved.push({ path: `content/${cname}/${e.path}`, data: e.data, mode: 0o644 });
      entries = entries.filter((e) => !inside.includes(e));
      entries.push({ path: rel, link: `/var/content/${cname}/${rel}` });
    }
    const contentControl = addDepends({
      Package: cname,
      Version: control.Version,
      Architecture: 'all',
      Maintainer: control.Maintainer,
      Description: `Content for ${control.Package}\nData files that can live on a USB drive or SD card.`,
      Section: 'content',
      License: control.License,
      Console: control.Console,
      ...(control['Display-Name'] ? { 'Display-Name': `${control['Display-Name']} (content)` } : {}),
      ...(control.Creator ? { Creator: control.Creator } : {}),
    }, consoleDepends(control.Console));
    out.push(makeCpkg(contentControl, {}, moved));
    const rec = `${cname} (= ${control.Version})`;
    main.Recommends = main.Recommends ? `${main.Recommends}, ${rec}` : rec;
  }
  out.unshift({ ...makeCpkg(main, controlFiles, entries), addedReadme, localVersion });
  return out;
}

module.exports = {
  EXT, PKG_FILE, packageFiles,
  ARCHES, SECTIONS, CONSOLE_TYPES, FAMILIES,
  parseControl, depNames, readCpkg, checkPackage, isContent, installedPaths,
  consoleDepends, addDepends, makeCpkg, buildFolder, readmeText, readmeFromControl, README_FIELDS,
};
