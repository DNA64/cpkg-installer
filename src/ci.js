'use strict';
// The .cpkg side of a central repository (ModHubRepo), run by its workflows.
//
//   cpkg/<Package>/        the package folder (CONTROL/ and its files), as convert makes it
//   cpkg/<Package>.json    { "maintainers": [{ "login": "alice", "id": 12345 }] }
//
// No built .cpkg goes into git. A pull request is checked by building it; after
// the merge, publish builds each new version once and keeps the result as a
// GitHub release tagged <Package>_<Version>. The index points at those files.
//
//   check    checks a pull request (--base, --head, --rules, --author, --author-id, --summary)
//   split    takes cpkg/ out of both checkouts, so Mod Hub Studio's check sees only its own files
//   publish  releases new versions and writes the index (--repo, --out, --problems)
//
// ID, namespace and maintainer rules come from Mod Hub Studio's src/central.js
// (--rules), so .hmod and .cpkg packages follow the same ones.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const P = require('./package');
const R = require('./repo');
const { checkPaths } = require('./policy');
const { RESERVED } = require('./commands');
const UI = require('./paths');

const DIR = 'cpkg';
const MAX_MB = 95;
const SCRIPTS = ['preinst', 'postinst', 'prerm', 'postrm'];
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const lower = (s) => String(s).toLowerCase();
const readText = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
// Mounted over on every console, whatever mods it has.
const MOUNTS = ['/', '/var/lib', '/usr/share/games', '/var/lib/clover/profiles/0'].map((p) => ({ path: p, type: 'bind', device: 'games and saves' }));

// ---- reading cpkg/ ----------------------------------------------------------------------

/** Every file under dir: [{ path, full, bad }]; bad = a link or special file. Never follows links. */
function listFolder(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFolder(dir, p));
    else out.push({ path: p, full: path.join(dir, p), bad: !e.isFile() });
  }
  return out;
}

/** cpkg/ as { packages: Map(id -> { dir, files, metaText, hash }), stray: [paths] }. */
function loadCpkg(root) {
  const base = path.join(root, DIR);
  const packages = new Map();
  const stray = [];
  if (!fs.existsSync(base)) return { packages, stray };
  if (!fs.lstatSync(base).isDirectory()) return { packages, stray: [DIR] };
  const get = (id) => { if (!packages.has(id)) packages.set(id, { dir: null, files: [], metaText: null, hash: null }); return packages.get(id); };
  for (const e of fs.readdirSync(base, { withFileTypes: true })) {
    const full = path.join(base, e.name);
    if (e.isDirectory()) {
      const p = get(e.name);
      p.dir = full;
      p.files = listFolder(full);
      p.hash = folderHash(p.files);
    } else if (e.isFile() && e.name.endsWith('.json')) get(e.name.slice(0, -5)).metaText = fs.readFileSync(full, 'utf8');
    else if (e.name !== '.gitkeep' || !e.isFile()) stray.push(`${DIR}/${e.name}`);
  }
  return { packages, stray };
}

/** One hash for a package folder's file names and contents. */
function folderHash(files) {
  const lines = files.map((f) => `${f.path}\0${f.bad ? 'link' : sha256(fs.readFileSync(f.full))}`).sort();
  return sha256(lines.join('\n'));
}

/** Build a package folder from a copy, so the checkout stays as it was. */
function buildCopy(dir) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkg-build-'));
  try {
    fs.cpSync(dir, path.join(tmp, 'p'), { recursive: true });
    return P.buildFolder(path.join(tmp, 'p'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** The package's maintainers, through Mod Hub Studio's parser (which also wants a version). */
function parseMeta(rules, text, id) {
  let m;
  try { m = JSON.parse(text); } catch { return { error: `${DIR}/${id}.json isn't valid JSON.` }; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { error: `${DIR}/${id}.json must be a JSON object.` };
  const r = rules.parseMeta(JSON.stringify({ ...m, version: '0' }), id);
  return r.error ? { error: r.error.split(rules.metaPath(id)).join(`${DIR}/${id}.json`) } : { maintainers: r.meta.maintainers };
}

const tagOf = (control) => `${control.Package}_${control.Version}`;

// ---- checks ----------------------------------------------------------------------------

/** Everything about one package folder that doesn't depend on who sent it. */
function checkFolder(id, pkg, { maxMB = MAX_MB } = {}) {
  const errors = [];
  const warnings = [];
  const notes = [];
  const at = `${DIR}/${id}`;
  for (const f of pkg.files.filter((x) => x.bad)) errors.push(`${at}/${f.path} is a link. List links in CONTROL/symlinks instead, one "path -> target" per line.`);
  if (errors.length) return { errors, warnings, notes, built: [] };
  if (!pkg.files.some((f) => f.path === 'CONTROL/control')) return { errors: [`${at} has no CONTROL/control file.`], warnings, notes, built: [] };
  const control = P.parseControl(fs.readFileSync(path.join(pkg.dir, 'CONTROL', 'control'), 'utf8'));
  if (control.Package !== id) errors.push(`${at}: CONTROL/control says Package: ${control.Package || '(nothing)'}. The folder must have the package's name.`);
  const v = control.Version || '';
  // The version goes into a git tag and a release file name, so ~, + and : can't be used.
  if (!/^[0-9][A-Za-z0-9.-]*$/.test(v) || /\.\.|\.$|\.lock$/.test(v)) errors.push(`${at}: Version "${v}" can't be published. Start with a digit and use only letters, digits, dots and hyphens.${/~local/.test(v) ? ' (~local marks a build made on your PC.)' : ''}`);
  if (errors.length) return { errors, warnings, notes, control, built: [] };

  let built;
  try { built = buildCopy(pkg.dir); } catch (e) { return { errors: [`${at} doesn't build: ${e.message.split(pkg.dir).join(at)}`], warnings, notes, control, built: [] }; }
  for (const b of built) {
    const read = P.readCpkg(b.cpkg, b.fileName);
    if (b.cpkg.length > maxMB * 1024 * 1024) errors.push(`${b.fileName} is ${(b.cpkg.length / 1048576).toFixed(1)} MB; this repository takes packages up to ${maxMB} MB.`);
    for (const i of P.checkPackage(read)) (i.level === 'error' ? errors : warnings).push(`${b.control.Package}: ${i.text}`);
    if (P.isContent(read.control)) continue;
    const paths = P.installedPaths(read);
    const say = new Set(checkPaths(paths, MOUNTS).map((x) => x.reason));
    for (const p of paths) {
      const r = RESERVED.find(([pre]) => p === pre || p.startsWith(pre + '/'));
      if (r) say.add(`${p} is ${r[1]}`);
      if (p.startsWith('/var/lib/clover/')) say.add(`${p} is in the console's data folder (saves and game flags). Put it there from a postinst, only when it's missing`);
      for (const [type, files] of Object.entries(UI.UI_TYPE_FILES || {})) {
        const ui = (UI.UI_DIRS[type] || {}).dir;
        if (ui && p.startsWith(ui + '/') && files.entries.some(([f]) => f === p.slice(ui.length + 1))) { say.add(`${p} is one of the ${type} menu's own files. Lay yours over it at boot instead (convert does this)`); break; }
      }
    }
    errors.push(...[...say].slice(0, 20).map((t) => `${b.control.Package}: ${t}.`));
    if (say.size > 20) errors.push(`${b.control.Package}: and ${say.size - 20} more paths like these.`);
    // cpkg-installer 0.21 to 0.32 could write a postrm that did this.
    for (const n of SCRIPTS) {
      if (/^\s*rm\s.*\/usr\/share\/(clover-ui|ui)\b/m.test(String(read.controlFiles[n] || ''))) errors.push(`${b.control.Package}: CONTROL/${n} deletes files in the console's menu folder. If cpkg-installer's convert made it, convert again with 0.33.0 or later.`);
    }
    // What runs as root on people's consoles: for whoever reviews it.
    const runs = [...SCRIPTS.filter((s) => read.controlFiles[s]).map((s) => `CONTROL/${s}`),
      ...read.data.filter((e) => e.type === 'file' && /^(\.\/)?etc\/(init\.d|console\/boot\.d|preinit\.d)\//.test(e.path)).map((e) => e.path.replace(/^\.\//, ''))];
    const elf = read.data.filter((e) => e.data && e.data.length > 4 && e.data.readUInt32BE(0) === 0x7f454c46).length;
    if (runs.length) notes.push(`${b.control.Package} runs scripts as root: ${runs.map((x) => `\`${x}\``).join(', ')}.`);
    if (elf) notes.push(`${b.control.Package} holds ${elf} compiled program or library file${elf > 1 ? 's' : ''}, which can't be read in review.`);
  }
  return { errors, warnings, notes, control, built };
}

/** Who owns each namespace, from the .hmod/.clvg packages, the .cpkg ones and namespaces.json. */
function registryOf(rules, root, cpkg) {
  const existing = new Map();
  const dir = path.join(root, 'packages');
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) if (/\.(hmod|clvg)$/i.test(f)) existing.set(f, { metaText: readText(path.join(dir, `${f}.json`)) });
  }
  for (const [id, p] of cpkg) {
    if (!p.dir || id.startsWith('unknown.')) continue; // nobody owns "unknown"
    const m = p.metaText == null ? {} : parseMeta(rules, p.metaText, id);
    existing.set(id, { metaText: m.maintainers ? JSON.stringify({ version: '0', maintainers: m.maintainers }) : null });
  }
  const ns = rules.parseNamespaces(readText(path.join(root, 'namespaces.json')));
  return { registry: rules.namespaceRegistry(existing, ns.namespaces), reserved: ns.reserved, error: ns.error };
}

/** Check a pull request's cpkg/ folder. base and head are checkouts; base decides who may do what. */
function checkCpkg({ rules, base, head, author, config = {} }) {
  const errors = [];
  const warnings = [];
  const approvals = [];
  const notes = [];
  const changes = [];
  const same = (a, b) => { const x = rules.person(a); const y = rules.person(b); return x.id && y.id ? x.id === y.id : lower(x.login) === lower(y.login); };
  const isIn = (who, list) => list.some((x) => same(who, x));
  const tell = (list) => list.map((p) => `${p.login}${p.id ? ` (GitHub ID ${p.id})` : ' (no GitHub ID recorded)'}`).join('; ');
  const isAdmin = isIn(author, config.admins || []);
  const who = rules.person(author).login;
  const before = loadCpkg(base);
  const after = loadCpkg(head);
  const reg = registryOf(rules, base, before.packages);
  if (reg.error) errors.push(reg.error);
  for (const s of after.stray) errors.push(`${s} doesn't belong there. ${DIR}/ holds one folder per package and its .json.`);

  for (const id of [...new Set([...before.packages.keys(), ...after.packages.keys()])].sort()) {
    const was = before.packages.get(id);
    const now = after.packages.get(id);
    const old = was && was.dir ? was : null;
    if (old && now && old.hash === now.hash && old.metaText === now.metaText) continue;
    const oldMeta = old && old.metaText != null ? parseMeta(rules, old.metaText, id) : {};
    const owners = oldMeta.maintainers || [];
    if (!now) {
      if (!isAdmin && !isIn(author, owners)) errors.push(`${who} can't ask to remove ${id}; only its maintainers (${rules.names(owners) || 'none listed'}) can.`);
      else approvals.push(`${id} would be removed. Its releases stay on GitHub, but it leaves the index.`);
      changes.push({ id, action: 'removed' });
      continue;
    }
    if (!now.dir) { errors.push(`${DIR}/${id}.json has no ${DIR}/${id}/ folder next to it.`); continue; }
    if (now.metaText == null) { errors.push(`${DIR}/${id}/ needs ${DIR}/${id}.json next to it: { "maintainers": [{ "login": "${who}" }] }`); continue; }
    const meta = parseMeta(rules, now.metaText, id);
    if (meta.error) { errors.push(meta.error); continue; }

    // IDs, namespaces and maintainers: Mod Hub Studio's rules.
    const idErrors = rules.idFormatErrors(id);
    if (idErrors.length) { errors.push(...idErrors); continue; }
    if (!old) {
      if (!isAdmin && !isIn(author, meta.maintainers)) errors.push(`${id} is new, so ${who} must be listed in its maintainers.`);
      if (id.startsWith('unknown.')) approvals.push(`${id} has no known author. Check that it may be shared, and that nobody has published it under their own name.`);
      else {
        const r = rules.checkNewId(id, { author, isAdmin, registry: reg.registry, reserved: reg.reserved });
        errors.push(...r.errors);
        approvals.push(...r.approvals);
      }
      const others = meta.maintainers.filter((p) => !same(author, p));
      if (others.length) approvals.push(`${id} also lists ${tell(others)} as maintainers. Merge only if they agreed.`);
    } else {
      if (!isAdmin && !isIn(author, owners)) errors.push(`${id} belongs to ${rules.names(owners) || 'someone else'}. Ask them to add ${who} as a maintainer.`);
      const key = (p) => `${lower(p.login)}#${p.id || ''}`;
      const added = meta.maintainers.filter((p) => !owners.some((o) => key(o) === key(p)));
      const gone = owners.filter((p) => !meta.maintainers.some((o) => key(o) === key(p)));
      if (added.length || gone.length) approvals.push(`${id} changes its maintainers.${added.length ? ` Adds ${tell(added)}.` : ''}${gone.length ? ` Removes ${tell(gone)}.` : ''}`);
      if (old.hash === now.hash) { changes.push({ id, action: 'maintainers changed' }); continue; }
    }

    const r = checkFolder(id, now, { maxMB: Number(config.maxPackageMB) || MAX_MB });
    errors.push(...r.errors);
    warnings.push(...r.warnings);
    notes.push(...r.notes);
    now.built = r.built;
    const version = r.control && r.control.Version;
    let from = null;
    if (old) {
      from = P.parseControl(readText(path.join(old.dir, 'CONTROL', 'control')) || '').Version || null;
      if (from && version && R.compareVersions(version, from) <= 0) errors.push(`${id} is already published at version ${from}. Raise Version in CONTROL/control above it (for a repackaging without a new release from the author, add a revision: ${from.replace(/-r\d+$/, '')}-r${Number((from.match(/-r(\d+)$/) || [])[1] || 0) + 1}).`);
    }
    changes.push({ id, action: old ? 'updated' : 'added', version, from, files: r.built.map((b) => `${b.fileName} (${b.cpkg.length.toLocaleString('en-US')} bytes)`) });
  }

  // Names the whole repository offers: no two packages may build the same one
  // (a "-content" package made from Data-Paths), and dependencies should exist.
  if (changes.length) {
    const offered = new Map();
    const provided = new Set();
    for (const [id, p] of after.packages) {
      if (!p.dir) continue;
      const c = P.parseControl(readText(path.join(p.dir, 'CONTROL', 'control')) || '');
      for (const n of [id, ...(c['Data-Paths'] ? [`${id}-content`] : [])]) {
        if (offered.has(n)) errors.push(`${id} and ${offered.get(n)} would both make a package called ${n}.`);
        offered.set(n, id);
      }
      P.depNames(c.Provides).forEach((n) => provided.add(n));
    }
    for (const [id, p] of after.packages) for (const b of p.built || []) {
      for (const alt of String(b.control.Depends || '').split(',').map((s) => s.trim()).filter(Boolean)) {
        const ns = P.depNames(alt);
        if (!ns.some((n) => offered.has(n) || provided.has(n) || n.startsWith('console-'))) warnings.push(`${id} depends on ${ns.join(' or ')}, which isn't in this repository. It can only be installed when another source has it.`);
      }
    }
  }
  return { errors, warnings: [...new Set(warnings)], approvals, notes, changes };
}

function report(r, who) {
  if (!r.changes.length && !r.errors.length) return '## .cpkg packages\n\nNo .cpkg packages change here.\n';
  const out = [`## .cpkg package check for ${who}`, ''];
  if (r.changes.length) {
    out.push('| Package | Change | Builds |', '|---|---|---|');
    for (const c of r.changes) out.push(`| \`${c.id}\` | ${c.action}${c.version ? ` → ${c.version}` : ''}${c.from ? ` (was ${c.from})` : ''} | ${(c.files || []).join('<br>')} |`);
    out.push('');
  }
  for (const [title, list] of [['Must fix', r.errors], ['Needs admin approval', r.approvals], ['For the reviewer', r.notes], ['Warnings', r.warnings]]) {
    if (list.length) out.push(`### ${title}`, ...list.map((x) => `- ${x}`), '');
  }
  if (!r.errors.length) out.push('All .cpkg checks passed.');
  return out.join('\n') + '\n';
}

/**
 * Mod Hub Studio's check doesn't know cpkg/ and would report every file in it, so
 * cpkg/ is taken out of both checkouts. Namespaces owned only through a .cpkg are
 * added to namespaces.json first, so an .hmod can't take them.
 */
function split({ rules, base, head }) {
  const cpkg = loadCpkg(base).packages;
  const all = registryOf(rules, base, cpkg).registry;
  const others = registryOf(rules, base, new Map()).registry;
  const file = path.join(base, 'namespaces.json');
  const was = readText(file);
  const headWas = readText(path.join(head, 'namespaces.json'));
  let ns = {};
  try { ns = JSON.parse(was || '{}'); } catch { ns = null; }
  const extra = [...all].filter(([k, e]) => !others.has(k) && e.owners.length);
  if (ns && extra.length) {
    ns.namespaces = { ...(ns.namespaces || {}) };
    for (const [, e] of extra) ns.namespaces[e.name] = e.owners.map((o) => rules.person(o).login);
    const text = JSON.stringify(ns, null, 2) + '\n';
    fs.writeFileSync(file, text);
    if (headWas === was) fs.writeFileSync(path.join(head, 'namespaces.json'), text); // else: the pull request's own change stays visible
  }
  for (const d of [base, head]) fs.rmSync(path.join(d, DIR), { recursive: true, force: true });
  return extra.map(([, e]) => e.name);
}

// ---- publishing ------------------------------------------------------------------------

/** GitHub releases through the gh command line tool, which the runners have. */
function ghReleases(repo) {
  const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
  return {
    /** The release's file names, or null when there's no such (published) release. */
    assets(tag) {
      try { return JSON.parse(gh('api', `repos/${repo}/releases/tags/${tag}`)).assets.map((a) => a.name); } catch (e) {
        if (/HTTP 404/.test(String(e.stderr))) return null;
        throw new Error(`couldn't ask GitHub about the release ${tag}: ${String(e.stderr || e.message).trim()}`);
      }
    },
    read(tag, name) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkg-rel-'));
      try {
        gh('release', 'download', tag, '-R', repo, '-p', name, '-D', tmp);
        return fs.readFileSync(path.join(tmp, name));
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    },
    /** gh uploads the files to a draft and publishes it last, so a release is never half there. */
    create(tag, { files, commit, title, notes }) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkg-rel-'));
      try {
        for (const f of files) fs.writeFileSync(path.join(tmp, f.name), f.data);
        fs.writeFileSync(path.join(tmp, 'notes'), notes);
        gh('release', 'create', tag, ...files.map((f) => path.join(tmp, f.name)), '-R', repo, '--target', commit, '--title', title, '--notes-file', path.join(tmp, 'notes'), '--latest=false');
      } catch (e) { throw new Error(`couldn't publish the release ${tag}: ${String(e.stderr || e.message).trim()}`); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    },
  };
}

/** Release what's new, then write the index of everything in cpkg/. One bad package doesn't stop the others. */
function publish({ root, out, commit, releases, downloadBase, config = {}, log = () => {} }) {
  const problems = [];
  const stanzas = [];
  const released = [];
  for (const [id, pkg] of [...loadCpkg(root).packages].sort(([a], [b]) => (a < b ? -1 : 1))) {
    try {
      if (!pkg.dir) throw new Error(`${DIR}/${id}.json has no folder next to it`);
      const r = checkFolder(id, pkg, { maxMB: Number(config.maxPackageMB) || MAX_MB });
      if (r.errors.length) throw new Error(r.errors.join(' '));
      const tag = tagOf(r.control);
      const infoName = `${tag}.json`;
      let info;
      const assets = releases.assets(tag);
      if (assets) {
        // Published before: its files are never replaced. The index entry was kept with them.
        if (!assets.includes(infoName)) throw new Error(`the release ${tag} has no ${infoName}, so it wasn't made by this workflow. Delete it to publish the version again, or raise the version`);
        info = JSON.parse(releases.read(tag, infoName).toString('utf8'));
        if (info.source !== pkg.hash) {
          problems.push(`${id}: its files changed after ${r.control.Version} was released. The released files stay as they are; raise the version to publish the change.`);
        }
      } else {
        const entries = r.built.map((b) => ({
          control: b.control,
          Filename: `${downloadBase}/${tag}/${b.fileName}`,
          Size: String(b.cpkg.length),
          MD5Sum: crypto.createHash('md5').update(b.cpkg).digest('hex'),
          SHA256sum: sha256(b.cpkg),
        }));
        info = { package: id, version: r.control.Version, commit, source: pkg.hash, index: R.indexText(entries, { 'Source-Commit': commit }) };
        releases.create(tag, {
          files: [...r.built.map((b) => ({ name: b.fileName, data: b.cpkg })), { name: infoName, data: JSON.stringify(info, null, 2) + '\n' }],
          commit,
          title: `${r.control['Display-Name'] || id} ${r.control.Version}`,
          notes: `${String(r.control.Description || '').split('\n').map((l) => l.trim()).join('\n')}\n\nBuilt from \`${DIR}/${id}\` at ${commit}.\n\n${r.built.map((b) => `- \`${b.fileName}\` SHA-256 \`${sha256(b.cpkg)}\``).join('\n')}\n`,
        });
        released.push(tag);
        log(`Released ${tag}`);
      }
      stanzas.push(info.index.trimEnd());
    } catch (e) { problems.push(`${id}: ${e.message}`); }
  }
  const text = stanzas.length ? stanzas.join('\n\n') + '\n' : '';
  const dir = path.join(out, DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Packages'), text);
  fs.writeFileSync(path.join(dir, 'Packages.gz'), zlib.gzipSync(Buffer.from(text)));
  log(`Wrote ${DIR}/Packages: ${R.parseIndex(text).filter((c) => c.Package).length} package(s), ${released.length} new release(s)`);
  return { problems, released };
}

// ---- command line ----------------------------------------------------------------------

async function main(argv) {
  const cmd = argv[0];
  const o = {};
  for (let i = 1; i < argv.length; i += 2) o[argv[i].replace(/^--/, '')] = argv[i + 1];
  const need = (...k) => { const m = k.filter((x) => !o[x]); if (m.length) throw new Error(`Missing ${m.map((x) => `--${x}`).join(', ')}`); };
  const loadRules = () => import(pathToFileURL(path.resolve(o.rules)).href);
  const configOf = (dir) => JSON.parse(readText(path.join(dir, 'repo.json')) || '{}');
  if (cmd === 'check') {
    need('base', 'head', 'rules', 'author');
    const author = { login: o.author, id: o['author-id'] };
    const r = checkCpkg({ rules: await loadRules(), base: o.base, head: o.head, author, config: configOf(o.base) });
    const text = report(r, o.author);
    process.stdout.write(text);
    if (o.summary) fs.appendFileSync(o.summary, text);
    return r.errors.length ? 1 : 0;
  }
  if (cmd === 'split') {
    need('base', 'head', 'rules');
    split({ rules: await loadRules(), base: o.base, head: o.head });
    return 0;
  }
  if (cmd === 'publish') {
    need('repo', 'out', 'problems');
    const repo = process.env.GITHUB_REPOSITORY;
    const commit = process.env.GITHUB_SHA;
    if (!repo || !commit) throw new Error('GITHUB_REPOSITORY and GITHUB_SHA must be set (GitHub Actions sets them)');
    const r = publish({
      root: o.repo, out: o.out, commit, config: configOf(o.repo), releases: ghReleases(repo), log: console.log,
      downloadBase: `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/releases/download`,
    });
    // Reported by the workflow's last step, so the rest of the site still goes out.
    fs.writeFileSync(o.problems, r.problems.map((p) => `${p.replace(/\n/g, ' ')}\n`).join(''));
    return 0;
  }
  throw new Error('Usage: cpkg-ci check | split | publish');
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e.message); process.exitCode = 2; });
}

module.exports = { loadCpkg, checkFolder, checkCpkg, split, publish, report };
