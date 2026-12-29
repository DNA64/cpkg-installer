'use strict';
// Repositories ("sources") on the PC, their indexes, and which repository each
// installed package came from.
//
// A source is a folder of .cpkg files with an opkg index (Packages); the default
// one, "local", is the packages folder next to the tool. An online source is a
// web address holding the same index (Packages.gz): the index is fetched into
// cache/<name>/ in the settings folder, and each .cpkg is downloaded only when it is
// installed, checked against the index's size and SHA-256 before use.
//
// Pinning: a package remembers the source it was installed from.
//   - Upgrades only come from that source.
//   - Local builds (the local source, or a .cpkg file installed directly) are
//     never replaced by another source: remove them first.
//   - A package from another source can be switched only on request
//     (install <name> --from <source>), after confirming.
//   - The same package is never installed from two sources.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const P = require('./package');
const { controlText } = require('./cpkg');

const LOCAL = 'local';

// ---- versions (Debian / opkg order: epoch, upstream, revision; "~" sorts first) --

function cmpPart(a, b) {
  const order = (c) => (c === '~' ? -1 : c === undefined ? 0 : /[A-Za-z]/.test(c) ? c.charCodeAt(0) : c.charCodeAt(0) + 256);
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    // Non-digits
    while ((i < a.length && !/\d/.test(a[i])) || (j < b.length && !/\d/.test(b[j]))) {
      const ca = i < a.length && !/\d/.test(a[i]) ? a[i] : undefined;
      const cb = j < b.length && !/\d/.test(b[j]) ? b[j] : undefined;
      const d = order(ca) - order(cb);
      if (d) return d < 0 ? -1 : 1;
      if (ca !== undefined) i++;
      if (cb !== undefined) j++;
    }
    // Digits
    let na = '';
    let nb = '';
    while (i < a.length && /\d/.test(a[i])) na += a[i++];
    while (j < b.length && /\d/.test(b[j])) nb += b[j++];
    const d = Number(na || 0) - Number(nb || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function splitVersion(v) {
  let s = String(v || '0');
  let epoch = 0;
  const e = s.match(/^(\d+):(.*)$/);
  if (e) { epoch = Number(e[1]); s = e[2]; }
  const r = s.lastIndexOf('-');
  return r >= 0 ? [epoch, s.slice(0, r), s.slice(r + 1)] : [epoch, s, ''];
}

/** -1, 0 or 1, as opkg orders versions. */
function compareVersions(a, b) {
  const [ea, ua, ra] = splitVersion(a);
  const [eb, ub, rb] = splitVersion(b);
  if (ea !== eb) return ea < eb ? -1 : 1;
  return cmpPart(ua, ub) || cmpPart(ra, rb);
}

// ---- indexes ------------------------------------------------------------------------

const hash = (algo, buf) => crypto.createHash(algo).update(buf).digest('hex');

/** The opkg index for the .cpkg files in a folder: one entry per file. */
function indexEntries(dir, { releaseBase } = {}) {
  const files = P.packageFiles(dir);
  return files.map((f) => {
    const buf = fs.readFileSync(path.join(dir, f));
    const pkg = P.readCpkg(buf, f);
    // GitHub Releases: one release per package version, tagged <Package>_<Version>.
    const Filename = releaseBase
      ? `${releaseBase.replace(/\/+$/, '')}/${encodeURIComponent(`${pkg.control.Package}_${pkg.control.Version}`)}/${encodeURIComponent(f)}`
      : f;
    return { control: pkg.control, Filename, Size: String(buf.length), MD5Sum: hash('md5', buf), SHA256sum: hash('sha256', buf) };
  });
}

function indexText(entries, extra = {}) {
  return entries.map((e) => {
    const c = { ...e.control, Filename: e.Filename, Size: e.Size, MD5Sum: e.MD5Sum, SHA256sum: e.SHA256sum, ...extra };
    return controlText(c).trimEnd();
  }).join('\n\n') + '\n';
}

/** Write Packages and Packages.gz for a folder; returns the entries. */
function writeIndex(dir, { commit, releaseBase } = {}) {
  const entries = indexEntries(dir, { releaseBase });
  const text = indexText(entries, commit ? { 'Source-Commit': commit } : {});
  fs.writeFileSync(path.join(dir, 'Packages'), text);
  fs.writeFileSync(path.join(dir, 'Packages.gz'), zlib.gzipSync(Buffer.from(text)));
  return entries;
}

function parseIndex(text) {
  return String(text).replace(/\r\n/g, '\n').split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean).map((b) => P.parseControl(b));
}

/**
 * A source's packages: [{ name, version, control, file, source }]. Reads its index;
 * a local folder whose index is missing or out of date is read from its files.
 */
function readSource(src) {
  if (src.online) return readOnline(src);
  const dir = src.dir;
  if (!fs.existsSync(dir)) return { packages: [], note: src.local ? null : `${dir} doesn't exist` };
  const files = P.packageFiles(dir);
  const idx = path.join(dir, 'Packages');
  let note = null;
  let entries = null;
  if (fs.existsSync(idx)) {
    const parsed = parseIndex(fs.readFileSync(idx, 'utf8'));
    const fresh = parsed.length === files.length && parsed.every((c) => {
      const f = path.join(dir, c.Filename || '');
      return files.includes(c.Filename) && fs.statSync(f).size === Number(c.Size);
    });
    if (fresh) entries = parsed.map((c) => ({ control: c, Filename: c.Filename }));
    else note = 'its index is out of date (run: cpkg-installer index)';
  }
  if (!entries) {
    entries = [];
    for (const f of files) {
      try { entries.push({ control: P.readCpkg(fs.readFileSync(path.join(dir, f)), f).control, Filename: f }); } catch { /* not a package */ }
    }
  }
  return {
    note,
    packages: entries.map((e) => ({ name: e.control.Package, version: e.control.Version, control: e.control, file: path.join(dir, e.Filename), source: src.name })),
  };
}

// ---- online sources -------------------------------------------------------------------

/** Where an index entry's file is: Filename may be a full address or relative to the source. */
function entryUrl(base, filename) {
  if (/^https?:\/\//i.test(filename)) return filename;
  return new URL(filename, base.endsWith('/') ? base : base + '/').href;
}

function readOnline(src) {
  const idx = path.join(src.dir, 'Packages');
  if (!fs.existsSync(idx)) return { packages: [], note: 'not fetched yet (no answer from it so far)' };
  const fetched = fs.statSync(idx).mtime;
  const parsed = parseIndex(fs.readFileSync(idx, 'utf8')).filter((c) => c.Package && c.Filename);
  return {
    note: src.stale ? `couldn't reach it; using the copy of its index from ${fetched.toISOString().slice(0, 16).replace('T', ' ')}` : null,
    packages: parsed.map((c) => {
      const url = entryUrl(src.url, c.Filename);
      const base = decodeURIComponent(url.split('/').pop().split('?')[0]);
      return {
        name: c.Package, version: c.Version, control: c, source: src.name,
        file: path.join(src.dir, 'files', base), url, size: Number(c.Size) || null, sha256: c.SHA256sum || null, md5: c.MD5Sum || null,
      };
    }),
  };
}

/** GET a URL into a Buffer, following redirects (GitHub release assets redirect). */
function fetchUrl(url, { redirects = 5, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(u.hostname))) {
      reject(new Error(`${url}: only https:// addresses are allowed (http:// only on this PC, for testing)`));
      return;
    }
    const lib = u.protocol === 'https:' ? require('https') : require('http');
    const req = lib.get(u, { headers: { 'User-Agent': 'cpkg-installer' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (!redirects) { reject(new Error(`${url}: too many redirects`)); return; }
        resolve(fetchUrl(new URL(res.headers.location, u).href, { redirects: redirects - 1, timeout }));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`${url}: ${res.statusCode} ${res.statusMessage || ''}`.trim())); return; }
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve(Buffer.concat(parts)));
      res.on('error', reject);
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`${url}: no answer after ${timeout / 1000} s`)));
    req.on('error', (e) => reject(new Error(e.message.startsWith(url) ? e.message : `${url}: ${e.message}`)));
  });
}

/** Fetch every online source's index into its cache (the old copy stays if it can't be reached). */
async function refreshSources(sources, log = () => {}, fetch = fetchUrl) {
  for (const src of sources.filter((s) => s.online)) {
    let text = null;
    let err = null;
    for (const name of ['Packages.gz', 'Packages']) {
      try {
        const buf = await fetch(entryUrl(src.url, name));
        text = name.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
        break;
      } catch (e) { err = err || e; }
    }
    if (text === null) {
      src.stale = true;
      log(`note: ${src.name}: ${err.message}`);
      continue;
    }
    fs.mkdirSync(src.dir, { recursive: true });
    fs.writeFileSync(path.join(src.dir, 'Packages'), text);
  }
}

/** Download the online packages among pkgs (or reuse a checked copy); returns their files. */
async function fetchPackages(pkgs, log = () => {}, fetch = fetchUrl) {
  for (const p of pkgs.filter((x) => x.url)) {
    const ok = (buf) => (!p.size || buf.length === p.size) && (!p.sha256 || hash('sha256', buf) === p.sha256.toLowerCase())
      && (p.sha256 || !p.md5 || hash('md5', buf) === p.md5.toLowerCase());
    if (fs.existsSync(p.file) && ok(fs.readFileSync(p.file))) continue;
    if (!p.sha256 && !p.md5) throw new Error(`${p.source}: the index has no checksum for ${p.name} ${p.version}; not downloading it`);
    log(`Downloading ${p.name} ${p.version} from ${p.source}…`);
    const buf = await fetch(p.url);
    if (p.size && buf.length !== p.size) throw new Error(`${p.name} ${p.version} from ${p.source}: the download is ${buf.length} bytes, the index says ${p.size}. Nothing was installed.`);
    if (!ok(buf)) throw new Error(`${p.name} ${p.version} from ${p.source}: the download doesn't match the checksum in the index (damaged, or changed since the index was made). Nothing was installed.`);
    fs.mkdirSync(path.dirname(p.file), { recursive: true });
    fs.writeFileSync(p.file, buf);
  }
}

// ---- sources on the PC ---------------------------------------------------------------

/** What to say when --from names a source that isn't there. */
function noSource(name, sources) {
  const address = name === 'modhub' ? 'https://dna64.github.io/ModHubRepo/cpkg/' : '<folder or https://address>';
  return `There's no source called ${name}. Your sources: ${sources.map((s) => s.name).join(', ')}.\nTo add it: cpkg-installer source add ${name} ${address}`;
}

function sourcesFile(home) { return path.join(home, 'sources.json'); }

/** [{ name, dir, local, online, url }]: "local" (the packages folder) always first. */
function loadSources(home, packagesDir) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(sourcesFile(home), 'utf8')); } catch { /* none yet */ }
  const out = [{ name: LOCAL, dir: packagesDir || path.join(home, 'packages'), local: true }];
  for (const s of list) {
    if (s.name === LOCAL) continue;
    if (s.url) out.push({ name: s.name, url: s.url, dir: path.join(home, 'cache', s.name), local: false, online: true });
    else out.push({ name: s.name, dir: path.resolve(home, s.dir), local: false });
  }
  return out;
}

function saveSources(home, sources) {
  // A folder inside the tool's own folder is saved relative to the settings, so
  // it's still found after a portable copy moves (another drive letter, say).
  const place = (dir) => {
    const inTool = path.basename(home) === 'data' && !/^\.\.([\\/]|$)/.test(path.relative(path.dirname(home), dir)) && !path.isAbsolute(path.relative(path.dirname(home), dir));
    return inTool ? path.relative(home, dir).split(path.sep).join('/') : dir;
  };
  fs.writeFileSync(sourcesFile(home), JSON.stringify(sources.filter((s) => !s.local).map((s) => (s.online ? { name: s.name, url: s.url } : { name: s.name, dir: place(s.dir) })), null, 2) + '\n');
}

/** Every package in every source, with the newest version per source. */
function catalog(sources) {
  const all = [];
  const notes = [];
  for (const s of sources) {
    const r = readSource(s);
    if (r.note) notes.push(`${s.name}: ${r.note}`);
    all.push(...r.packages);
  }
  return { all, notes };
}

function newest(pkgs) {
  return pkgs.slice().sort((a, b) => compareVersions(b.version, a.version))[0];
}

/**
 * Which file to install for a name. origins: { name: source } of installed
 * packages. Returns { pkg } or { error } or { ask } (a switch to confirm).
 */
function pick(name, cat, sources, { installed, origins, from }) {
  const offers = cat.all.filter((p) => p.name === name);
  if (!offers.length) return { error: `${name} isn't in any source (${sources.map((s) => s.name).join(', ')})` };
  const have = installed[name];
  const origin = have ? (origins[name] || LOCAL) : null;
  const bySource = (s) => offers.filter((p) => p.source === s);
  if (from && !sources.some((s) => s.name === from)) return { error: `There's no source called ${from}` };
  if (have) {
    const want = from || origin;
    if (want !== origin) {
      if (origin === LOCAL) return { error: `${name} is installed from a local build, which no source replaces. Remove it first (cpkg-installer remove ${name}), then install it from ${want}.` };
      if (!bySource(want).length) return { error: `${want} doesn't have ${name}` };
      return { pkg: newest(bySource(want)), ask: `${name} is installed from ${origin}. Switch it to ${want}?` };
    }
    if (!bySource(origin).length) return { error: `${name} is installed from ${origin}, which doesn't have it any more` };
    return { pkg: newest(bySource(origin)) };
  }
  if (from) return bySource(from).length ? { pkg: newest(bySource(from)) } : { error: `${from} doesn't have ${name}` };
  const srcs = [...new Set(offers.map((p) => p.source))];
  if (srcs.length > 1) return { error: `${name} is in more than one source (${srcs.join(', ')}). Choose one with --from <source>` };
  return { pkg: newest(offers) };
}

/** Names that sources other than "local" offer: local builds of them get "~local". */
function remoteNames(sources) {
  const names = new Set();
  for (const s of sources.filter((x) => !x.local)) for (const p of readSource(s).packages) names.add(p.name);
  return names;
}

/**
 * What install/upgrade should do with its arguments: names come from the sources
 * (pinned), files are local builds; upgradeAll finds newer versions in each
 * installed package's own source. Returns { files, pool, srcMap, switches } or
 * { error } or { nothing }.
 */
async function planInstall({ upgradeAll, args, sources, installed, origins, from, log = () => {}, confirm = async () => false }) {
  const cat = catalog(sources);
  for (const n of cat.notes) log(`note: ${n}`);
  const srcMap = new Map();
  const switches = [];
  const isFile = (a) => P.PKG_FILE.test(a) || a.includes('/') || a.includes('\\') || fs.existsSync(a);
  let names = args.filter((a) => !isFile(a));
  const files = args.filter(isFile);
  const isLocal = (name) => (sources.find((s) => s.name === name) || {}).local;
  if (upgradeAll) {
    for (const [n, f] of Object.entries(installed)) {
      if (/^console-/.test(n)) continue;
      const own = origins[n] || LOCAL;
      if (!sources.some((s) => s.name === own)) log(`note: ${n} came from ${own}, which isn't one of your sources, so it can't be checked for updates`);
      const mine = cat.all.filter((p) => p.name === n && p.source === own);
      const best = mine.length ? newest(mine) : null;
      if (best && compareVersions(best.version, f.Version) > 0) names.push(n);
      for (const other of cat.all.filter((p) => p.name === n && p.source !== own && !isLocal(p.source))) {
        if (compareVersions(other.version, f.Version) > 0 && (!best || compareVersions(other.version, best.version) > 0)) {
          log(`  ${n}: ${other.source} has ${other.version} (installed ${f.Version} from ${own}); switch with: install ${n} --from ${other.source}`);
        }
      }
    }
    names = [...new Set(names)];
    if (!names.length) return { nothing: 'Everything is up to date.' };
    log(`Upgrading: ${names.join(', ')}`);
  }
  if (!names.length && !files.length) return { error: 'Give package names, .cpkg files or folders' };
  for (const n of names) {
    const r = pick(n, cat, sources, { installed, origins, from });
    if (r.error) return { error: r.error };
    if (r.ask) {
      if (!(await confirm(r.ask))) return { error: `${n} not switched (--yes switches without asking)` };
      switches.push(n);
    }
    files.push(r.pkg.file);
    srcMap.set(path.resolve(r.pkg.file), r.pkg.source);
  }
  // Dependencies: from the sources, newest per name, never something already
  // installed, and only what the requested packages need (worked out from the
  // indexes, so online packages are downloaded only when they're used).
  const candidates = [];
  const seen = new Set();
  for (const p of cat.all.slice().sort((a, b) => compareVersions(b.version, a.version))) {
    if (installed[p.name] || seen.has(p.name)) continue;
    seen.add(p.name);
    candidates.push(p);
  }
  const chosen = [];
  for (const f of files) {
    const known = cat.all.find((p) => path.resolve(p.file) === path.resolve(f));
    if (known) { chosen.push(known); continue; }
    try { chosen.push({ control: P.readCpkg(fs.readFileSync(f), path.basename(f)).control }); } catch { /* reported by install */ }
  }
  const gives = (p) => [p.name || p.control.Package, ...P.depNames(p.control.Provides)];
  const have = new Set([...Object.keys(installed), ...chosen.flatMap(gives)]);
  for (const c of Object.values(installed)) for (const g of P.depNames(c.Provides)) have.add(g);
  const pool = [];
  let queue = chosen;
  while (queue.length) {
    const next = [];
    for (const p of queue) {
      for (const d of P.depNames(`${p.control.Depends || ''},${p.control.Recommends || ''}`)) {
        if (have.has(d)) continue;
        const c = candidates.find((x) => !pool.includes(x) && gives(x).includes(d));
        if (!c) continue;
        pool.push(c);
        gives(c).forEach((g) => have.add(g));
        next.push(c);
      }
    }
    queue = next;
  }
  for (const p of pool) if (!srcMap.has(path.resolve(p.file))) srcMap.set(path.resolve(p.file), p.source);
  const downloads = [...chosen, ...pool].filter((p) => p.url);
  // A file named directly: from the source whose folder holds it, else a local build.
  for (const f of files) {
    if (srcMap.has(path.resolve(f))) continue;
    const s = sources.find((x) => path.resolve(path.dirname(f)) === path.resolve(x.dir));
    srcMap.set(path.resolve(f), s && !s.local ? s.name : LOCAL);
  }
  return { files, pool: pool.map((p) => p.file), srcMap, switches, downloads };
}

// ---- origins on the console --------------------------------------------------------

const { ORIGINS } = require('./target');

function parseOrigins(text) {
  const out = {};
  for (const l of String(text || '').split('\n')) {
    const m = l.match(/^(\S+)\t(\S+)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function originsText(map) {
  return Object.entries(map).sort(([a], [b]) => a.localeCompare(b)).map(([n, s]) => `${n}\t${s}`).join('\n') + '\n';
}

module.exports = {
  LOCAL, ORIGINS, compareVersions, indexEntries, indexText, writeIndex, parseIndex, readSource,
  noSource, loadSources, saveSources, catalog, newest, pick, planInstall, remoteNames, parseOrigins, originsText,
  entryUrl, fetchUrl, refreshSources, fetchPackages,
};
