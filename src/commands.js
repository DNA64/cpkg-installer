'use strict';
// The tool's commands. Each takes a Target (one console) or works offline.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { controlText } = require('./cpkg');
const { gzip } = require('./archive');
const { checkPaths, mountFor } = require('./policy');
const P = require('./package');
const { basePackages } = require('./base');
const { q, TOOL, OLD_TOOL, CONTENT, FEED, DB } = require('./target');

const RESERVED = [
  [DB, "opkg's package database"],
  [TOOL, "this tool's own files"],
  [OLD_TOOL, "this tool's own files (its old name)"],
  [CONTENT, 'the content destination and the feed'],
  ['/var/content', 'the content links console-base manages'],
  ['/etc/console/type', "the console's identity (console-<type>)"],
];
const RESTART_RANK = { none: 0, ui: 1, console: 2 };

class UserError extends Error {}

function under(p, prefix) {
  return p === prefix || p.startsWith(prefix + '/');
}

function hash(alg, buf) {
  return crypto.createHash(alg).update(buf).digest('hex');
}

// ---- Loading packages from the PC ----------------------------------------------

function loadCpkgFiles(args) {
  const files = [];
  for (const a of args) {
    if (!fs.existsSync(a)) throw new UserError(`${a} doesn't exist`);
    if (fs.statSync(a).isDirectory()) {
      const found = P.packageFiles(a).map((n) => path.join(a, n));
      if (!found.length) throw new UserError(`${a} has no .cpkg files`);
      files.push(...found);
    } else files.push(a);
  }
  return files.map((f) => {
    const buf = fs.readFileSync(f);
    const pkg = P.readCpkg(buf, path.basename(f));
    return { ...pkg, buf, file: f, name: pkg.control.Package, version: pkg.control.Version };
  });
}

function printProblems(pkgs, log) {
  let errors = 0;
  for (const p of pkgs) {
    for (const pr of p.issues) {
      log(`  ${pr.level === 'error' ? 'ERROR' : 'warn '}  ${p.name || path.basename(p.file)}: ${pr.text}`);
      if (pr.level === 'error') errors++;
    }
  }
  return errors;
}

// ---- check (offline) ------------------------------------------------------------

function check(args, log) {
  const pkgs = loadCpkgFiles(args);
  for (const p of pkgs) p.issues = P.checkPackage(p);
  const errors = printProblems(pkgs, log);
  for (const p of pkgs) {
    const n = p.issues.filter((i) => i.level === 'error').length;
    log(`${n ? 'FAIL' : 'OK  '}  ${p.name} ${p.version} (${p.control.Architecture}, ${P.isContent(p.control) ? 'content' : 'system'} package, ${p.data.filter((e) => e.type !== 'dir').length} files)`);
  }
  return errors === 0;
}

// ---- build (offline) ------------------------------------------------------------

function build(dir, outDir, log, opts = {}) {
  const built = P.buildFolder(dir, opts);
  fs.mkdirSync(outDir, { recursive: true });
  let ok = true;
  for (const b of built) {
    if (b.localVersion) log(`  note   ${b.control.Package}: a source also has this package, so this local build is version ${b.control.Version}`);
    if (b.addedReadme) log(`  note   ${b.control.Package}: the folder had no CONTROL/readme.md; added one made from the control fields (unknown fields left blank)`);
    const file = path.join(outDir, b.fileName);
    fs.writeFileSync(file, b.cpkg);
    fs.rmSync(file.replace(/\.cpkg$/, '.ipk'), { force: true }); // the same build under the old extension
    const pkg = P.readCpkg(b.cpkg, b.fileName);
    const issues = P.checkPackage(pkg);
    for (const i of issues) log(`  ${i.level === 'error' ? 'ERROR' : 'warn '}  ${b.control.Package}: ${i.text}`);
    if (issues.some((i) => i.level === 'error')) ok = false;
    log(`Built ${file}`);
  }
  return ok;
}

// ---- setup ----------------------------------------------------------------------

async function setup(t, opkgBinary, log) {
  const type = await t.consoleType();
  if (!type) throw new UserError("Couldn't tell which console this is (hakchi didn't report a console type)");
  log(`Console type: ${type}`);
  await t.sh(`mkdir -p ${q(t.sys(TOOL + '/bin'))} ${q(t.sys(TOOL + '/lists'))} ${q(t.sys(TOOL + '/tmp'))} ${q(t.sys(TOOL + '/cache'))} ${q(t.sys(DB + '/info'))} ${q(t.sys(CONTENT))}`);
  await t.put(t.sys(TOOL + '/bin'), [{ path: 'opkg', data: opkgBinary, mode: 0o755 }]);
  await t.sh(`chmod 755 ${q(t.sys(TOOL + '/bin/opkg'))}; touch ${q(t.sys(DB + '/status'))}`);
  if (t.driveRoot) await t.sh(`mkdir -p ${q(t.driveRoot)}`);
  await t.writeConf();
  const base = basePackages(type).map((b) => ({ ...P.readCpkg(b.cpkg, b.fileName), buf: b.cpkg, file: b.fileName, name: b.control.Package, version: b.control.Version }));
  await pushFeed(t, base);
  let r = await t.opkg('update');
  if (r.code === 0) r = await t.opkg(`install -d root ${base.map((b) => b.name).join(' ')}`);
  await cleanFeed(t);
  if (r.code !== 0) throw new UserError(`Installing the console base failed:\n${r.out}`);
  await t.linkContent();
  log(`Installed opkg and the console base (${base.map((b) => `${b.name} ${b.version}`).join(', ')}).`);
  log(`Destinations: ${Object.entries(t.dests()).map(([n, r2]) => `${n} ${r2}`).join(', ')}`);
}

// Simple version order for the base's own versions (digits and dots).
function olderThan(a, b) {
  const pa = String(a || '0').split(/[^0-9]+/).map(Number);
  const pb = String(b || '0').split(/[^0-9]+/).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

/** The console base on the console vs the one in this tool: [{ name, have, want }] that are older. */
async function baseOutdated(t) {
  const type = await t.consoleType();
  const inst = await t.installed();
  return basePackages(type).map((b) => ({ name: b.control.Package, have: inst[b.control.Package] && inst[b.control.Package].Version, want: b.control.Version, b }))
    .filter((x) => !x.have || olderThan(x.have, x.want));
}

/** Bring the console base up to this tool's version (before installs), saying so. */
async function updateBase(t, log) {
  const old = await baseOutdated(t);
  if (!old.length) return false;
  log(`Updating the console base: ${old.map((x) => `${x.name} ${x.have || '(missing)'} → ${x.want}`).join(', ')}`);
  const pkgs = old.map((x) => ({ ...P.readCpkg(x.b.cpkg, x.b.fileName), buf: x.b.cpkg, file: x.b.fileName, name: x.name, version: x.want }));
  await pushFeed(t, pkgs);
  let r = await t.opkg('update');
  if (r.code === 0) r = await t.opkg(`install -d root ${pkgs.map((p) => p.name).join(' ')}`);
  await cleanFeed(t);
  if (r.code !== 0) throw new UserError(`Updating the console base failed:\n${r.out}`);
  return true;
}

// ---- leftovers ------------------------------------------------------------------
// hakchi's layer over the firmware is /var/lib/hakchi/rootfs: anything there at a
// menu path is a change someone made (an hmod, or one that wasn't fully removed).
// A package that lays its files over the menu at boot hides such a file while
// it's installed, and the file shows again when the package is removed.
const HAKCHI_ROOTFS = '/var/lib/hakchi/rootfs';
const LEFTOVERS = TOOL + '/leftovers';

/** Files in hakchi's layer at menu paths these packages cover: [{ pkg, path }]. */
async function findLeftovers(t, args) {
  const PATHS = require('./paths');
  const type = await t.consoleType();
  const ui = PATHS.UI_DIRS[type];
  if (!ui) return [];
  const pkgs = loadCpkgFiles(args).filter((p) => p.name && !P.isContent(p.control));
  const owned = await t.ownedFiles();
  const cands = [];
  for (const p of pkgs) {
    const prefix = `usr/share/${p.name}/`;
    for (const e of p.data) {
      const rel = e.path.replace(/^\.\//, '');
      if (e.type !== 'file' || !rel.startsWith(prefix + 'resources/')) continue;
      const menuPath = `${ui.dir}/${rel.slice(prefix.length)}`;
      if (!owned.has(menuPath)) cands.push({ pkg: p.name, path: menuPath });
    }
  }
  if (!cands.length) return [];
  const present = new Set(await t.existing(cands.map((c) => HAKCHI_ROOTFS + c.path)));
  return cands.filter((c) => present.has(HAKCHI_ROOTFS + c.path));
}

/** Move leftovers out of hakchi's layer into a dated backup folder; returns it. */
async function moveLeftovers(t, list, log) {
  const dir = `${LEFTOVERS}/${new Date().toISOString().replace(/[:.]/g, '-')}`;
  for (const l of list) {
    const to = dir + l.path;
    await t.sh(`mkdir -p ${q(t.sys(path.posix.dirname(to)))} && mv ${q(t.sys(HAKCHI_ROOTFS + l.path))} ${q(t.sys(to))}`);
    log(`  moved ${HAKCHI_ROOTFS}${l.path} → ${to}`);
  }
  log(`To put them back: cpkg-installer run "cp -a ${dir}/. ${HAKCHI_ROOTFS}/" and restart the console.`);
  return dir;
}

// ---- Covers: packages that lay their files over the system's ---------------------

const THEME_MANAGER_FILES = ['/etc/preinit.d/b8024_themeselector', '/etc/console/theme-manager'];

function coversOf(control, uiDir) {
  return String(control.Covers || '').split(',').map((x) => x.trim()).filter(Boolean)
    .map((x) => (x.startsWith('$CONSOLE_UI') ? (uiDir ? uiDir + x.slice('$CONSOLE_UI'.length) : null) : x)).filter(Boolean);
}

/** The installed hmods, by name (Hakchi2 CE keeps an uninstall script for each). */
async function installedHmods(t) {
  const r = await t.sh(`ls ${q(t.sys('/var/lib/hakchi/hmod'))} 2>/dev/null`);
  return r.stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('uninstall-')).map((l) => l.slice('uninstall-'.length));
}

/** What's bind-mounted where right now: { mountpoint: root inside its filesystem }. */
async function bindMounts(t) {
  const r = await t.sh('cat /proc/self/mountinfo 2>/dev/null');
  const out = {};
  for (const l of r.stdout.split('\n')) {
    const f = l.split(' ');
    if (f.length > 5 && f[3] !== '/') out[f[4].replace(/\\040/g, ' ')] = f[3].replace(/\\040/g, ' ');
  }
  return out;
}

/**
 * Packages that lay files over the system (Covers) can't share a file with
 * another such package, or with something already mounted there (an hmod's
 * theme), unless a theme manager (Theme Selector) applies the themes.
 */
async function checkCovers(t, type, pkgs, log) {
  const PATHS = require('./paths');
  const uiDir = PATHS.UI_DIRS[type] && PATHS.UI_DIRS[type].dir;
  const covering = pkgs.filter((p) => p.control.Covers);
  if (!covering.length) return;
  const controls = await t.allControls();
  const manager = (await t.existing(THEME_MANAGER_FILES)).length
    || Object.values(controls).some((c) => /\bmenu-theme-manager\b/.test(c.Provides || ''))
    || pkgs.some((p) => /\bmenu-theme-manager\b/.test(p.control.Provides || ''));
  if (manager) {
    log('A theme manager (Theme Selector) is installed: themes are picked there, so their own boot hooks do nothing and they can sit side by side.');
    return;
  }
  let mounts = null;
  let hmods = null;
  for (const p of covering) {
    const mine = new Set(coversOf(p.control, uiDir));
    for (const [n, c] of Object.entries(controls)) {
      if (n === p.name || !c.Covers) continue;
      const shared = coversOf(c, uiDir).filter((x) => mine.has(x));
      if (shared.length) p.issues.push({ level: 'error', text: `${n} also changes ${shared.slice(0, 3).map((x) => x.split('/').slice(-2).join('/')).join(', ')}${shared.length > 3 ? ` and ${shared.length - 3} more` : ''}. Remove it first (cpkg-installer remove ${n})` });
    }
    for (const o of covering) {
      if (o === p || o.name === p.name) continue;
      const shared = coversOf(o.control, uiDir).filter((x) => mine.has(x));
      if (shared.length && p.name < o.name) p.issues.push({ level: 'error', text: `${o.name}, installed with it, changes the same files (${shared[0].split('/').slice(-2).join('/')}…): install one of them` });
    }
    // Something already mounted over a covered file (an hmod's theme, say).
    if (!mounts) mounts = await bindMounts(t);
    const foreign = [...mine].filter((x) => mounts[t.sys(x)] && !mounts[t.sys(x)].includes(`/${p.name}/`));
    if (foreign.length) {
      if (!hmods) hmods = await installedHmods(t);
      p.issues.push({
        level: 'error',
        text: `something already lays its own file over ${foreign[0]}${foreign.length > 1 ? ` (and ${foreign.length - 1} more)` : ''}, from ${mounts[t.sys(foreign[0])]}. That's usually a theme hmod: uninstall it in Hakchi2 CE first${hmods.length ? ` (installed hmods: ${hmods.join(', ')})` : ''}`,
      });
    }
  }
}

// ---- where installed packages came from --------------------------------------------

async function getOrigins(t) {
  const R = require('./repo');
  return R.parseOrigins((await t.sh(`cat ${q(t.sys(R.ORIGINS))} 2>/dev/null`)).stdout);
}

async function setOrigins(t, changes) {
  const R = require('./repo');
  const map = await getOrigins(t);
  for (const [n, s] of Object.entries(changes)) {
    if (s) map[n] = s;
    else delete map[n];
  }
  const text = R.originsText(map);
  await t.sh(`mkdir -p ${q(t.sys(path.posix.dirname(R.ORIGINS)))} && printf %s ${q(text)} > ${q(t.sys(R.ORIGINS))}`);
  return map;
}

/** "x is not installed", with the closest installed names (or the whole list). */
function notInstalled(name, inst) {
  const norm = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  const words = (x) => x.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const lev = (a, b) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length];
  };
  const names = Object.keys(inst).filter((n) => !isBase(n)).sort();
  const want = norm(name);
  const ws = words(name);
  const scored = names.map((n) => {
    const nn = norm(n);
    const shared = ws.filter((w) => words(n).some((v) => v.includes(w) || w.includes(v))).length;
    const close = nn.includes(want) || want.includes(nn) || lev(nn, want) <= Math.max(2, Math.floor(want.length / 5));
    return { n, score: (close ? 10 : 0) + shared };
  }).filter((x) => x.score >= 2).sort((a, b) => b.score - a.score || a.n.localeCompare(b.n));
  if (scored.length) return `${name} is not installed. Did you mean ${scored.slice(0, 3).map((x) => x.n).join(' or ')}?`;
  if (!names.length) return `${name} is not installed (no packages are installed, apart from the console base)`;
  return `${name} is not installed. Installed packages: ${names.slice(0, 10).join(', ')}${names.length > 10 ? `, … (run: cpkg-installer list)` : ''}`;
}

async function pushFeed(t, pkgs) {
  const stanzas = [];
  const entries = [];
  const seen = new Set();
  for (const p of pkgs) {
    const fileName = `${p.name}_${p.version}_${p.control.Architecture}${P.EXT}`;
    if (seen.has(fileName)) continue;
    seen.add(fileName);
    entries.push({ path: fileName, data: p.buf, mode: 0o644 });
    const ctl = { ...p.control };
    delete ctl.Filename; delete ctl.Size; delete ctl.MD5Sum; delete ctl.SHA256sum;
    stanzas.push(controlText({ ...ctl, Filename: fileName, Size: String(p.buf.length), MD5Sum: hash('md5', p.buf), SHA256sum: hash('sha256', p.buf) }));
  }
  const index = Buffer.from(stanzas.join('\n'));
  entries.push({ path: 'Packages', data: index }, { path: 'Packages.gz', data: gzip(index) });
  await t.sh(`rm -rf ${q(t.sys(FEED))} && mkdir -p ${q(t.sys(FEED))}`);
  await t.put(t.sys(FEED), entries);
}

async function cleanFeed(t) {
  // opkg also keeps a copy of every package it installed in cache_dir: drop it,
  // internal storage is too small for that.
  await t.sh(`rm -rf ${q(t.sys(FEED))} ${q(t.sys(TOOL + '/lists'))}/* ${q(t.sys(TOOL + '/tmp'))}/* ${q(t.sys(TOOL + '/cache'))}/* 2>/dev/null; true`);
}

async function requireSetUp(t) {
  if (!(await t.isSetUp())) throw new UserError('opkg is not set up on this console yet. Run: cpkg-installer setup');
  await t.writeConf(); // the drive may have come or gone since last time
}

// ---- install --------------------------------------------------------------------

/**
 * Install (or upgrade to) the given packages.
 * opts: { repo: [folders with extra .cpkg files for dependencies], internal, reinstall }
 * Returns { restart: 'none'|'ui'|'console', changed: [names] }.
 */
async function install(t, args, opts, log) {
  await requireSetUp(t);
  // Packages may need a newer console base than the console has (console-base
  // 0.2.0 added /usr/lib/console/paths): update it first, as setup would.
  await updateBase(t, log);
  const type = await t.consoleType();
  const requested = loadCpkgFiles(args);
  const pool = (opts.pool ? loadCpkgFiles(opts.pool) : opts.repo?.length ? loadCpkgFiles(opts.repo) : []).filter((p) => !requested.some((r) => r.file === p.file));
  const extra = needed(requested, pool);
  const all = [...requested, ...extra];
  const owned = await t.ownedFiles();
  const before = await t.installed();
  // Pinning: a package stays with the source it was installed from. A file named
  // directly is a local build.
  const R = require('./repo');
  const srcOf = (p) => (opts.sources && opts.sources.get(path.resolve(p.file))) || R.LOCAL;
  const origins = await getOrigins(t);
  for (const p of all) {
    if (!p.name || !before[p.name] || (opts.switch || []).includes(p.name)) continue;
    const from = origins[p.name] || R.LOCAL;
    if (from !== srcOf(p)) {
      p.pinned = from === R.LOCAL
        ? `${p.name} is installed from a local build, which no source replaces. Remove it first, then install it from ${srcOf(p)}`
        : `${p.name} is installed from ${from}${srcOf(p) === R.LOCAL ? ', so a local build can\'t replace it' : ''}. Remove it first${srcOf(p) === R.LOCAL ? '' : `, or switch with: install ${p.name} --from ${srcOf(p)}`}`;
    }
  }

  for (const p of all) {
    p.issues = P.checkPackage(p);
    if (p.pinned) p.issues.push({ level: 'error', text: p.pinned });
    const c = p.control;
    if (!p.name) continue;
    // Right console?
    const consoles = String(c.Console || 'all').split(',').map((s) => s.trim());
    if (!consoles.includes('all') && type && !consoles.includes(type) && !consoles.includes(P.CONSOLE_TYPES[type])) {
      p.issues.push({ level: 'error', text: `made for ${c.Console}, but this console is ${type}` });
    }
    if (P.isContent(c)) continue;
    // Path rule (system packages).
    const paths = P.installedPaths(p);
    for (const bad of checkPaths(paths, t.mounts)) p.issues.push({ level: 'error', text: `${bad.reason}` });
    for (const pth of paths) {
      const r = RESERVED.find(([prefix]) => under(pth, prefix));
      if (r && !p.name.startsWith('console-')) p.issues.push({ level: 'error', text: `${pth} is ${r[1]}` });
    }
  }
  // Files already on the console that opkg doesn't own (hakchi, an hmod, the stock firmware).
  const systemPkgs = all.filter((p) => p.name && !P.isContent(p.control));
  const candidates = [...new Set(systemPkgs.flatMap((p) => P.installedPaths(p)))].filter((x) => !owned.has(x));
  const present = new Set(await t.existing(candidates));
  // A config file (conffiles) already on the console is the user's: kept, as the
  // hmod's own install script did, instead of being a clash.
  // A leftover that is byte for byte the package's own copy changes nothing when
  // the package takes it over, so it isn't a clash. Only outside the root overlay:
  // removing a file there that the firmware also has would hide the firmware's copy.
  const same = new Set();
  {
    const crypto = require('crypto');
    const want = {};
    for (const p of systemPkgs) for (const e of p.data || []) {
      const x = '/' + e.path.replace(/^\.\//, '');
      if (e.type !== 'dir' && e.type !== 'symlink' && present.has(x) && e.data) want[x] = crypto.createHash('md5').update(e.data).digest('hex');
    }
    const off = Object.keys(want).filter((x) => { const m = mountFor(x, t.mounts || []); return m && m.path !== '/'; });
    if (off.length) {
      const back = Object.fromEntries(off.map((x) => [t.sys(x), x]));
      const r = await t.sh(`md5sum ${Object.keys(back).map(q).join(' ')} 2>/dev/null`);
      for (const line of r.stdout.split('\n')) {
        const m = line.match(/^([0-9a-f]{32})\s+(.+)$/);
        if (m && back[m[2]] && want[back[m[2]]] === m[1]) same.add(back[m[2]]);
      }
    }
    if (same.size) log(`Already on the console with the same content, taken over by the package: ${[...same].join(', ')}`);
  }
  const keep = [];
  const confOf = (p) => new Set(String((p.controlFiles && (p.controlFiles.conffiles || p.controlFiles['./conffiles'])) || '').split('\n').map((l) => l.trim()).filter(Boolean));
  for (const p of systemPkgs) {
    const conf = confOf(p);
    const clash = P.installedPaths(p).filter((x) => present.has(x) && !conf.has(x) && !same.has(x));
    for (const x of P.installedPaths(p)) if (present.has(x) && conf.has(x)) keep.push(x);
    if (clash.length) {
      p.issues.push({
        level: 'error',
        text: `would overwrite ${clash.length} file(s) that opkg didn't install (from hakchi, an hmod or the firmware): ${clash.slice(0, 5).join(', ')}${clash.length > 5 ? ', …' : ''}`,
      });
    }
  }
  await checkCovers(t, type, systemPkgs, log);
  const errors = printProblems(all, log);
  if (errors) throw new UserError(`Nothing was installed: ${errors} problem(s) above.`);

  // Where content packages go.
  const contentDest = (p) => (t.driveRoot && !opts.internal && p.control['Install-Location'] !== 'internal' ? 'drive' : 'content');
  const contentReq = requested.filter((p) => P.isContent(p.control));
  const systemReq = requested.filter((p) => !P.isContent(p.control));
  // Content that a requested system package recommends, and that came from --repo.
  const recommended = new Set(systemReq.flatMap((p) => P.depNames(p.control.Recommends)));
  for (const p of extra) if (P.isContent(p.control) && recommended.has(p.name) && !contentReq.includes(p)) contentReq.push(p);

  // Config files kept: set aside now, put back over the package's default after.
  const KEEP = TOOL + '/keep';
  if (keep.length) {
    log(`Keeping the config file(s) already on the console: ${keep.join(', ')}`);
    for (const x of keep) await t.sh(`mkdir -p ${q(t.sys(path.posix.dirname(KEEP + x)))} && mv ${q(t.sys(x))} ${q(t.sys(KEEP + x))}`);
  }
  const restoreKept = async () => {
    for (const x of keep) await t.sh(`[ -f ${q(t.sys(KEEP + x))} ] && mkdir -p ${q(t.sys(path.posix.dirname(x)))} && mv -f ${q(t.sys(KEEP + x))} ${q(t.sys(x))}`);
    if (keep.length) await t.sh(`rm -rf ${q(t.sys(KEEP))}`);
  };
  await pushFeed(t, all);
  const force = opts.reinstall ? ' --force-reinstall' : '';
  let r = await t.opkg('update');
  if (r.code !== 0) { await cleanFeed(t); await restoreKept(); throw new UserError(`opkg couldn't read the feed:\n${r.out}`); }
  // When opkg stops part-way (a preinst said no, a file clash), it leaves the
  // package half-installed. Clear that, so the console is as it was before.
  const fail = async () => {
    await cleanFeed(t);
    await restoreKept();
    const debris = Object.keys(await t.unfinished()).filter((n) => all.some((p) => p.name === n));
    for (const n of debris) await t.opkg(`remove --force-depends ${n}`);
    if (debris.length) log(`Cleaned up what opkg left part-way: ${debris.join(', ')}`);
    await t.linkContent();
    // opkg carries on with the other packages after one fails: say which made it.
    const now = await t.installed();
    const done = all.filter((p) => now[p.name] && now[p.name].Version === p.version && (!before[p.name] || before[p.name].Version !== p.version)).map((p) => p.name);
    const notDone = requested.filter((p) => !now[p.name] || now[p.name].Version !== p.version).map((p) => p.name);
    throw new UserError(`${done.length ? `Installed: ${done.join(', ')}. ` : ''}Not installed: ${notDone.join(', ') || 'none'} (see opkg's messages above).`);
  };
  const groups = {};
  for (const p of contentReq) (groups[contentDest(p)] ||= []).push(p.name);
  for (const [dest, names] of Object.entries(groups)) {
    log(`Installing content onto ${dest === 'drive' ? `the drive (${t.driveRoot})` : 'internal storage'}: ${names.join(', ')}`);
    r = await t.opkg(`install -d ${dest}${force} ${names.join(' ')}`);
    log(indent(r.out));
    if (r.code !== 0) await fail();
  }
  if (systemReq.length) {
    log(`Installing: ${systemReq.map((p) => `${p.name} ${p.version}`).join(', ')}`);
    r = await t.opkg(`install -d root${force} ${systemReq.map((p) => p.name).join(' ')}`);
    log(indent(r.out));
    if (r.code !== 0) await fail();
  }
  await cleanFeed(t);
  await restoreKept();
  await t.linkContent();

  const after = await t.installed();
  const changed = Object.keys(after).filter((n) => !before[n] || before[n].Version !== after[n].Version || opts.reinstall && requested.some((p) => p.name === n));
  let restart = 'none';
  for (const n of changed) {
    const ctl = P.parseControl((await t.controlOf(n, after[n].dest)) || '');
    const want = ctl.Restart || all.find((p) => p.name === n)?.control.Restart || 'none';
    if (RESTART_RANK[want] > RESTART_RANK[restart]) restart = want;
  }
  // Always restart the console after installing or upgrading anything :
  // boot hooks, init scripts and daemons only start cleanly from a fresh boot.
  if (changed.length) restart = 'console';
  // Remember where each installed package came from.
  const origin = {};
  for (const n of changed) {
    const p = all.find((x) => x.name === n);
    if (p) origin[n] = srcOf(p);
  }
  if (Object.keys(origin).length) await setOrigins(t, origin);
  return { restart, changed };
}

/** The packages from the --repo pool that the requested ones need, directly or not. */
function needed(requested, pool) {
  const picked = [];
  const names = (p) => [p.name, ...P.depNames(p.control.Provides)];
  const have = new Set(requested.flatMap(names));
  let queue = [...requested];
  while (queue.length) {
    const next = [];
    for (const p of queue) {
      for (const dep of P.depNames(`${p.control.Depends || ''},${p.control.Recommends || ''}`)) {
        if (have.has(dep)) continue;
        const cands = pool.filter((c) => !picked.includes(c) && names(c).includes(dep));
        if (!cands.length) continue;
        // The newest version if the pool holds several.
        const best = cands.sort((a, b) => (a.version < b.version ? 1 : -1))[0];
        picked.push(best);
        names(best).forEach((n) => have.add(n));
        next.push(best);
      }
    }
    queue = next;
  }
  return picked;
}

function indent(text) {
  return String(text || '').trim().split('\n').filter(Boolean).map((l) => `    ${l}`).join('\n');
}

// ---- remove ---------------------------------------------------------------------

async function remove(t, args, opts, log) {
  await requireSetUp(t);
  // A package file works too: its Package field says which package to remove.
  // If the file isn't here, its name does: <Package>_<Version>_<Architecture>.cpkg.
  const names = args.map((a) => {
    if (!P.PKG_FILE.test(a)) return a;
    let n = null;
    if (fs.existsSync(a)) n = P.readCpkg(fs.readFileSync(a), path.basename(a)).control.Package;
    if (!n) n = path.basename(a).split('_')[0].replace(P.PKG_FILE, '');
    log(`${path.basename(a)} is ${n}`);
    return n;
  });
  const inst = await t.installed();
  for (const n of names) {
    if (!inst[n]) throw new UserError(notInstalled(n, inst));
    if (isBase(n)) throw new UserError(`${n} is part of the console base; use uninstall-tool to remove everything`);
  }
  const ctl = await t.allControls();
  // Packages that stay may not lose something they depend on (by name or by
  // what it provides): opkg only checks names, and add-ons often name a virtual one.
  {
    const going = new Set(names);
    const gives = (n) => [n, ...P.depNames(ctl[n]?.Provides)];
    const stillGiven = (d) => Object.keys(ctl).some((o) => !going.has(o) && gives(o).includes(d));
    const blocked = [];
    for (const n of names) {
      const users = Object.keys(ctl).filter((o) => !going.has(o) && !isBase(o)
        && P.depNames(ctl[o].Depends).some((d) => gives(n).includes(d) && !stillGiven(d)));
      if (users.length) blocked.push(`${n} is needed by ${users.join(', ')}`);
    }
    if (blocked.length) {
      const users = [...new Set(blocked.flatMap((b) => b.split(' is needed by ')[1].split(', ')))];
      throw new UserError(`${blocked.join('; ')}. Remove them together: cpkg-installer remove ${[...users, ...names].join(' ')}`);
    }
  }
  // What else goes: content packages the removed ones recommend, and (with
  // --autoremove) packages installed only as dependencies. Anything still
  // needed by a package that stays is kept. (opkg's own --autoremove fails on
  // virtual and alternative dependencies, which every Console field creates.)
  const removing = new Set(names);
  const provides = (n) => [n, ...P.depNames(ctl[n]?.Provides)];
  const neededBy = (n) => Object.keys(ctl).filter((o) => !removing.has(o) && P.depNames(`${ctl[o].Depends || ''},${ctl[o].Recommends || ''}`).some((d) => provides(n).includes(d)));
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of [...removing]) {
      for (const d of P.depNames(`${ctl[r]?.Depends || ''},${ctl[r]?.Recommends || ''}`)) {
        const cand = Object.keys(ctl).find((c) => c === d);
        if (!cand || removing.has(cand) || isBase(cand)) continue;
        const ownContent = P.isContent(ctl[cand]) && P.depNames(ctl[r]?.Recommends).includes(cand);
        const auto = opts.autoremove && ctl[cand]['Auto-Installed'] === 'yes';
        if ((ownContent || auto) && !neededBy(cand).length) { removing.add(cand); grew = true; }
      }
    }
  }
  const extra = [...removing].filter((n) => !names.includes(n));
  if (extra.length) log(`Also removing what nothing else needs: ${extra.join(', ')}`);
  let restart = 'none';
  for (const n of removing) {
    const want = ctl[n]?.Restart || 'none';
    if (RESTART_RANK[want] > RESTART_RANK[restart]) restart = want;
  }
  // One opkg run per package: the ones named first, then what they used, then
  // content. opkg refuses to remove a package another one still names, even in
  // the same command, and within one run it doesn't release folders that two of
  // the removed packages share.
  // Dependents before what they depend on.
  const order = [];
  const pending = new Set(removing);
  const gives2 = (n) => [n, ...P.depNames(ctl[n]?.Provides)];
  while (pending.size) {
    const next = [...pending].find((n) => ![...pending].some((o) => o !== n && P.depNames(`${ctl[o]?.Depends || ''},${ctl[o]?.Recommends || ''}`).some((d) => gives2(n).includes(d))))
      || [...pending][0];
    order.push(next); pending.delete(next);
  }
  const steps = [...order.filter((n) => !P.isContent(ctl[n] || {})), ...order.filter((n) => P.isContent(ctl[n] || {}))].map((n) => [n]);
  // Config files: opkg deletes the unchanged ones and leaves the edited ones (and
  // any "-opkg" copy an upgrade put beside them). Noted now, dealt with after.
  const conf = {};
  for (const n of order) {
    const root = t.dests()[inst[n].dest];
    const text = (await t.sh(`cat ${q((root === '/' ? '' : root) + DB + '/info/' + n + '.conffiles')} 2>/dev/null`)).stdout;
    const files = text.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('/') && !l.split('/').includes('..'))
      .map((l) => (t.sysroot !== '/' && l.startsWith(t.sysroot + '/') ? l.slice(t.sysroot.length) : l));
    if (inst[n].dest === 'root' && files.length) conf[n] = { files, listed: new Set(await t.fileList(n, 'root')) };
  }
  let failed = false;
  for (const step of steps) {
    const r = await t.opkg(`remove ${step.join(' ')}`);
    log(indent(r.out));
    if (r.code !== 0) { failed = true; break; }
  }
  await t.linkContent();
  const after = await t.installed();
  const gone = Object.keys(inst).filter((n) => !after[n]);
  if (failed || order.some((n) => after[n])) throw new UserError(`opkg failed; see above.${gone.length ? ` Removed anyway: ${gone.join(', ')}` : ''}`);
  if (gone.length) await setOrigins(t, Object.fromEntries(gone.map((n) => [n, null])));
  const owned = await t.ownedFiles();
  const candidates = gone.filter((n) => conf[n]).flatMap((n) => conf[n].files).flatMap((f) => [f, `${f}-opkg`]).filter((f) => !owned.has(f));
  const kept = await t.existing([...new Set(candidates)]);
  if (kept.length && opts.purge) {
    await t.sh(`rm -f ${kept.map((f) => q(t.sys(f))).join(' ')}`);
    // Then the package's own folders, when that emptied them (rmdir only removes empty ones).
    const listed = new Set(gone.filter((n) => conf[n]).flatMap((n) => [...conf[n].listed]).map((f) => f.replace(/\/+$/, '')));
    const dirs = new Set();
    for (const f of kept) for (let d = path.posix.dirname(f); d.split('/').length > 2; d = path.posix.dirname(d)) if (listed.has(t.sys(d)) || listed.has(d)) dirs.add(d);
    for (const d of [...dirs].filter((x) => !owned.has(x)).sort((a, b) => b.length - a.length)) await t.sh(`rmdir ${q(t.sys(d))} 2>/dev/null; true`);
    log(`Deleted config file(s): ${kept.join(', ')}`);
  } else if (kept.length) {
    log(`Kept the config file(s) you changed: ${kept.join(', ')}`);
    log(`A later install uses them again. To delete them now: cpkg-installer run "rm ${kept.join(' ')}" (remove --purge does it along with the package)`);
  }
  return { restart, removed: gone, kept: opts.purge ? [] : kept };
}

function isBase(n) {
  return n === 'console-base' || /^console-[a-z]+-[a-z]+$/.test(n);
}

// ---- list / info ----------------------------------------------------------------

async function list(t, log) {
  await requireSetUp(t);
  const inst = await t.installed();
  const origins = await getOrigins(t);
  const rows = [];
  for (const [n, f] of Object.entries(inst).sort(([a], [b]) => a.localeCompare(b))) {
    const ctl = P.parseControl((await t.controlOf(n, f.dest)) || '');
    rows.push([n, f.Version, f.dest, isBase(n) ? '' : (origins[n] || 'local'), ctl['Display-Name'] || '']);
  }
  const heads = ['Package', 'Version', 'Where', 'From', 'Name'];
  const w = [0, 1, 2, 3].map((i) => Math.max(...rows.map((r) => r[i].length), heads[i].length));
  log(heads.map((h, i) => (i < 4 ? h.padEnd(w[i]) : h)).join('  '));
  for (const r of rows) log(r.map((v, i) => (i < 4 ? v.padEnd(w[i]) : v)).join('  ').trimEnd());
  if (!t.driveRoot && t.media) log(`\nA drive is mounted at ${t.media} but has no hakchi folder, so it isn't used.`);
  return rows;
}

// ---- built packages (on the PC) ---------------------------------------------------

/** The .cpkg files in a folder: [{ name, version, arch, console, file }], newest version per name last. */
function builtPackages(dir) {
  if (!fs.existsSync(dir)) return [];
  return P.packageFiles(dir).map((f) => {
    try {
      const p = P.readCpkg(fs.readFileSync(path.join(dir, f)), f);
      return { name: p.control.Package, version: p.control.Version, arch: p.control.Architecture, console: p.control.Console || '', display: p.control['Display-Name'] || '', file: f };
    } catch (e) {
      return { name: f, version: '?', arch: '?', console: '', display: `can't be read: ${e.message}`, file: f };
    }
  });
}

/** list --built: what's in the packages folder, and (with a console) whether it's installed. */
async function listBuilt(dir, t, log) {
  const built = builtPackages(dir);
  if (!built.length) { log(`No .cpkg files in ${dir}`); return []; }
  const inst = t ? await t.installed() : null;
  const state = (b) => {
    if (!inst) return '';
    const have = inst[b.name];
    if (!have) return 'not installed';
    if (have.Version === b.version) return 'installed';
    return olderThan(have.Version, b.version) ? `older installed (${have.Version})` : `newer installed (${have.Version})`;
  };
  const rows = built.map((b) => [b.name, b.version, b.console || 'all', ...(inst ? [state(b)] : []), b.display]);
  const heads = ['Package', 'Version', 'Console', ...(inst ? ['On the console'] : []), 'Name'];
  const w = heads.slice(0, -1).map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  log(`Built packages in ${dir}:`);
  log(heads.map((h, i) => (i < w.length ? h.padEnd(w[i]) : h)).join('  '));
  for (const r of rows) log(r.map((v, i) => (i < w.length ? v.padEnd(w[i]) : v)).join('  ').trimEnd());
  if (!inst) log('\n(Add --check, with a console connected, to see which are installed.)');
  return rows;
}

/** The PC files of built packages: .cpkg files, package folders and reports. */
function builtFiles(dir, names) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    const full = path.join(dir, f);
    const isDir = fs.statSync(full).isDirectory();
    let name = null;
    if (P.PKG_FILE.test(f)) name = f.split('_')[0];
    else if (/\.conversion\.txt$/.test(f)) name = f.replace(/\.conversion\.txt$/, '');
    else if (isDir && fs.existsSync(path.join(full, 'CONTROL', 'control'))) name = f;
    else if (f === 'conversion-summary.txt' && !names) name = '*';
    if (!name) continue;
    if (names && !names.some((n) => name === n || name === `${n}-content`)) continue;
    out.push({ name, path: full, isDir });
  }
  return out;
}

async function info(t, name, log) {
  await requireSetUp(t);
  const inst = await t.installed();
  if (!inst[name]) throw new UserError(notInstalled(name, inst));
  const ctl = await t.controlOf(name, inst[name].dest);
  log((ctl || '').trim());
  log(`Installed in: ${inst[name].dest}`);
  const files = await t.fileList(name, inst[name].dest);
  log(`Files (${files.length}):`);
  for (const f of files) log(`  ${f}`);
}

// ---- uninstall-tool -------------------------------------------------------------

async function uninstallTool(t, log) {
  if (!(await t.isSetUp())) { log('opkg is not set up on this console; nothing to remove.'); return; }
  await t.writeConf();
  const inst = await t.installed();
  const others = Object.keys(inst).filter((n) => !isBase(n));
  if (others.length) throw new UserError(`Remove these packages first: ${others.join(', ')}`);
  // console-<type> first, then console-base, one run each (see remove).
  const base = Object.keys(inst).sort((a, b) => (a === 'console-base') - (b === 'console-base'));
  for (const n of base) {
    const r = await t.opkg(`remove --force-removal-of-essential-packages ${n}`);
    if (r.code !== 0) throw new UserError(`Removing ${n} failed:\n${r.out}`);
  }
  await t.sh(`rm -rf ${q(t.sys(TOOL))} ${q(t.sys(DB))} ${q(t.sys(CONTENT))} ${q(t.sys('/var/content'))}${t.driveRoot ? ' ' + q(t.driveRoot) : ''}`);
  log('Removed opkg, the console base and the package database from the console.');
}


// ---- paths --scan -----------------------------------------------------------------

/** Check the console path database against the connected console. */
async function scanPaths(t, outDir, log) {
  const PATHS = require('./paths');
  const type = await t.consoleType();
  if (!type) throw new UserError("Couldn't tell which console this is (hakchi didn't report a console type)");
  const family = P.CONSOLE_TYPES[type];
  const ui = PATHS.UI_DIRS[type];
  log(`Console type: ${type}`);
  const clover = (await t.sh(`cat ${q(t.sys('/etc/clover/ui'))} 2>/dev/null`)).stdout.trim();
  const dirs = (await t.sh(`ls -d ${q(t.sys('/usr/share/clover-ui'))} ${t.sys('/usr/share/ui')}/* 2>/dev/null`)).stdout.split('\n').map((l) => l.trim()).filter(Boolean)
    .map((d) => (t.sysroot === '/' ? d : d.slice(t.sysroot.length)));
  log(`Menu folders on this console: ${dirs.join(', ') || 'none'}${clover ? ` (/etc/clover/ui says "${clover}")` : ''}`);
  const lines = [`# cpkg-installer ${require('../package.json').version} paths --scan`, `type ${type}`, `etc/clover/ui ${clover || '-'}`, `menu folders ${dirs.join(' ') || '-'}`];
  if (!ui) {
    log(`The database has no menu folder for ${type}.`);
  } else if (!dirs.includes(ui.dir)) {
    log(`WRONG  the database says the menu is in ${ui.dir} (${ui.source}), but there's no such folder here`);
  } else {
    log(`ok     the menu is in ${ui.dir}, as the database says (${ui.source}${ui.source === 'assumed' ? '; now seen' : ''})`);
  }
  const scanDir = ui && dirs.includes(ui.dir) ? ui.dir : dirs.find((d) => d !== '/usr/share/clover-ui') || dirs[0];
  if (scanDir) {
    const r = await t.sh(`cd ${q(t.sys(scanDir))} && find . 2>/dev/null`);
    const have = new Set(r.stdout.split('\n').map((l) => l.trim().replace(/^\.\/?/, '')).filter(Boolean));
    lines.push('', `## ${scanDir}`, ...[...have].sort());
    const def = PATHS.UI_TYPE_FILES[type] || PATHS.UI_FILES[family];
    if (def) {
      let good = 0;
      for (const [p, source] of def.entries) {
        const rel = p.replace(/\/$/, '');
        if (have.has(rel)) good++;
        else log(`WRONG  ${scanDir}/${p} is in the database (${source}) but not here`);
      }
      log(`ok     ${good} of ${def.entries.length} known ${PATHS.UI_TYPE_FILES[type] ? type : family} menu paths are here`);
      for (const c of def.closed) {
        const known = new Set(def.entries.map(([p]) => p).filter((p) => p.startsWith(c) && p.length > c.length).map((p) => c + p.slice(c.length).split('/')[0]));
        const extra = [...have].filter((p) => p.startsWith(c) && p.length > c.length && !p.slice(c.length).includes('/') && !known.has(p));
        for (const x of extra) log(`NEW    ${scanDir}/${x} isn't in the database (which says it knows everything in ${c})`);
      }
    }
    log(`${have.size} paths in ${scanDir}`);
  }
  const file = path.join(outDir, `ui-${type}.txt`);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  log(`Saved the listing as ${file}: share it to add this console's paths to the database.`);
}

module.exports = { check, build, setup, install, remove, list, info, uninstallTool, scanPaths, baseOutdated, updateBase, notInstalled, findLeftovers, moveLeftovers, builtPackages, listBuilt, builtFiles, getOrigins, setOrigins, coversOf, checkCovers, bindMounts, isBase, RESERVED, UserError };
