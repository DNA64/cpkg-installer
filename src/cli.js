#!/usr/bin/env node
'use strict';
// cpkg-installer: install opkg .cpkg packages on a Hakchi2 CE modded NES Classic,
// SNES Classic / Super Famicom or Genesis Mini over the USB network link.

const fs = require('fs');
const path = require('path');
const C = require('./commands');
const { Target, q } = require('./target');
const VERSION = require('../package.json').version;

const DEFAULT_HOST = '169.254.13.37';
const HOME = path.join(__dirname, '..');
const PACKAGES = path.join(HOME, 'packages');
// Settings (sources, last address, downloads): data/ in the tool's folder.
let settings = null;
function SETTINGS() {
  if (!settings) {
    const r = require('./settings').openSettings(HOME);
    settings = r.dir;
    const b = r.brought.find((x) => x.name === 'sources.json');
    if (b) console.log(`(your sources were moved here from ${b.from})`);
  }
  return settings;
}
const R = require('./repo');

const HELP = `cpkg-installer ${VERSION}: install .cpkg packages on a Hakchi2 CE console

Usage: node dist\\cpkg-installer.cjs <command> [options]

On the console (connected by USB, with Hakchi2 CE's shell running):
  setup                  Put opkg and the console base on the console (run once;
                         run again to update them)
  install <file.cpkg|folder>...
                         Install or upgrade packages. A folder means every .cpkg in it.
                         --repo <folder>   more .cpkg files to take dependencies from
                         --internal        put content packages on internal storage
                         --reinstall       reinstall even if this version is installed
                         --no-restart      don't restart the menu or the console
                         --remove-leftovers  move aside files an earlier hmod left
                                           at menu paths a package covers (asked
                                           otherwise)
  remove <package or file.cpkg>... | remove --all
                         Remove packages. --purge also deletes their config
                         files, even ones you changed (normally those stay).
                         (--autoremove also removes dependencies
                         nothing needs any more; --all removes every package
                         but the console base, asking first unless --yes)
  list                   Show what is installed, and where
  info <package>         Show a package's details and files
  restart [--ui]         Restart the console by memboot (or only the menu, with --ui)
  run "<command>"        Run a shell command on the console and show its output
  install <name>... [--from <source>]
                         Install packages by name from the sources (see below),
                         with what they depend on. A package stays with the
                         source it came from; --from switches one from another
                         source (asks first). Local builds are never replaced:
                         remove them first
  upgrade                With no names: upgrade every package that its own
                         source has a newer version of; says when another
                         source has a newer one
  search [<words>] [--check]
                         Find packages in the sources (no console needed);
                         --check also says what's installed
  sources                List the sources: "local" (the packages folder) and
                         any added ones
  source add <name> <folder or https://address> | source remove <name>
                         Add or remove a source: a folder of .cpkg files with an
                         index, or an online repository (its address holds
                         Packages.gz). Online packages are downloaded when
                         installed and checked against the index's SHA-256
  index [<folder>] [--commit <id>] [--release-url <url>]
                         Write the opkg index (Packages, Packages.gz) for a
                         folder of .cpkg files, default the packages folder;
                         --commit records the commit the packages were built from;
                         --release-url points each entry at a GitHub release
                         (<url>/<Package>_<Version>/<file>), as in
                         https://github.com/<owner>/<repo>/releases/download
  list --built [--check]   List the .cpkg files in the packages folder (no console
                         needed); --check also says which are installed, older
                         or not installed on the connected console
  clean <name>... | --all  Delete built packages from the packages folder: their
                         .cpkg, package folder and report (asks first; --yes
                         doesn't). Never touches the console or the hmods folder
  status                 Show the console, its destinations and free space
  paths --scan           Check the console path database against this console and
                         save what's in its menu folder to ui-<type>.txt
  uninstall-tool         Remove opkg and the console base (only when no other
                         packages are installed)

On this PC only:
  check <file.cpkg|folder>...  Check packages against the package format's rules
  build <folder> [--out <folder>]
                         Make .cpkg files from a folder: CONTROL/control (+ scripts,
                         conffiles) and the files to install. Applies Console and
                         Data-Paths. Writes to the current folder by default.
  convert [<file.hmod or folder>] [--out <folder>]
                         Turn hmods into package folders, .cpkg files and a
                         report. With no file named, converts every .hmod in
                         the hmods folder next to the tool; output goes to the
                         packages folder unless --out says otherwise.
                         Information the hmod doesn't give is asked for (Enter
                         skips a question and leaves it blank; ! skips the rest),
                         or given with --name, --creator, --version, --category,
                         --description, --license, --homepage, --maintainer,
                         --id and --console. A package whose author isn't known
                         gets an ID in the "unknown" namespace (unknown.<name>).
                         Every package gets a CONTROL/readme.md (the hmod's
                         readme with its front matter completed, or a new one).
                         Menu paths are checked against the console path
                         database; it asks before making each fix it proposes
                         (--fix 1,3 or --fix all makes them without asking).
                         --no-prompt never asks; --no-build only writes folders.
  paths [<console type>] Show the console path database: where each console keeps
                         its menu, and the menu files mods change
  version                Show the version

Connection: --host <address> (default ${DEFAULT_HOST} by USB, then the last
  Wi-Fi address, then an mDNS search), --port <n>
`;

function parseArgs(argv) {
  const flags = ['internal', 'reinstall', 'no-restart', 'autoremove', 'purge', 'ui', 'help', 'no-build', 'no-prompt', 'scan', 'remove-leftovers', 'built', 'check', 'all', 'yes'];
  // (--from, --commit take a value)
  const opts = { _: [], repo: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { opts._.push(a); continue; }
    const k = a.slice(2);
    if (flags.includes(k)) opts[k] = true;
    else if (k === 'repo') opts.repo.push(argv[++i]);
    else {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new C.UserError(`--${k} needs a value (for example --${k} ${k === 'from' ? 'test' : k === 'host' ? '192.168.1.50' : '<value>'})`);
      opts[k] = v; i++;
    }
  }
  return opts;
}

// The console's last network address (Wi-Fi), tried before searching again.
const LAST_HOST = () => path.join(SETTINGS(), 'last-host.txt');

async function connectConsole(opts) {
  const { connect } = require('./ssh-shell');
  const conn = (host) => connect({ host, port: opts.port ? Number(opts.port) : 22, user: 'root', password: '' });
  const remember = (host) => { try { fs.writeFileSync(LAST_HOST(), host + '\n'); } catch { /* not important */ } };
  if (opts.host) { const sh = await conn(opts.host); if (!/^(127\.|localhost)/.test(opts.host)) remember(opts.host); return sh; }
  let first;
  try {
    return await conn(DEFAULT_HOST);
  } catch (e) { first = e; }
  // Over Wi-Fi: the address that worked last time, then a search by mDNS (Wi-Fi
  // multicast is unreliable, so a second, longer one if the first finds nothing).
  let last = null;
  try { last = fs.readFileSync(LAST_HOST(), 'utf8').trim() || null; } catch { /* none yet */ }
  if (last && last !== DEFAULT_HOST) {
    try {
      const sh = await conn(last);
      console.log(`(no answer at ${DEFAULT_HOST} by USB; connected at ${last}, the address that worked last time)`);
      opts.host = last;
      return sh;
    } catch { /* moved or off */ }
  }
  const { discover } = require('./mdns');
  let found = await discover({ timeout: 3000 }).catch(() => []);
  if (!found.length) found = await discover({ timeout: 8000 }).catch(() => []);
  if (!found.length) {
    throw new Error(`${first.message}\nNo console answered by USB${last ? `, at ${last} (last time's address),` : ''} or to a network search.\nIs it on, and connected by USB or Wi-Fi? Over Wi-Fi you can give its address: --host 192.168.x.x`);
  }
  console.log(`(no answer at ${DEFAULT_HOST} by USB; found ${found[0].name} at ${found[0].address} by mDNS)`);
  opts.host = found[0].address;
  const sh = await conn(opts.host);
  remember(opts.host);
  return sh;
}

// Test-only options let the whole tool run against a folder on a PC.
function targetOptions(opts) {
  if (!opts.sysroot) return {};
  return {
    sysroot: opts.sysroot,
    runner: opts.runner || '',
    mountsText: opts.mounts ? fs.readFileSync(opts.mounts, 'utf8') : 'rootfs / overlay rw 0 0\n',
    media: opts.media || null,
    type: opts.type || null,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bootId(shell) {
  return (await shell.exec('cat /proc/sys/kernel/random/boot_id 2>/dev/null')).stdout.trim();
}

// The only software restart that works on these consoles: hakchi's kexec
// memboot (the kernel's own restart hangs them).
// It runs detached from SSH, so stopping the SSH server can't kill it halfway.
const RESTART_LOG = '/var/lib/cpkg-installer/restart.log';
const RESTART_PENDING = '/var/lib/cpkg-installer/restart.pending';

async function memboot(shell, opts) {
  const before = await bootId(shell);
  await shell.exec('sync');
  console.log('Restarting the console (memboot) ...');
  // Our own copy of hakchi's memboot (src/memboot.sh: USB switched off before
  // the unmount, and logged); it runs detached, so the SSH session ending can't stop it.
  const script = fs.readFileSync(path.join(HOME, 'src', 'memboot.sh'));
  const { tar } = require('./archive');
  await shell.putTar('/var/lib/cpkg-installer', tar([{ path: 'memboot.sh', data: script, mode: 0o755 }]));
  await Promise.race([
    shell.exec(`rm -f ${RESTART_LOG}; echo "${before}" > ${RESTART_PENDING}; sync; setsid sh /var/lib/cpkg-installer/memboot.sh </dev/null >/dev/null 2>&1 & echo started`).catch(() => {}),
    sleep(100),
  ]);
  await sleep(3000);
  try { shell.close(); } catch {}
  const { connect } = require('./ssh-shell');
  const { discover } = require('./mdns');
  const started = Date.now();
  let sawDown = false, lastNote = 0, hinted = false;
  while (Date.now() - started < 300000) {
    const found = await discover({ timeout: 2500 }).catch(() => []);
    if (!found.length) sawDown = true;
    for (const host of [...new Set([...found.map((c) => c.address), opts.host || DEFAULT_HOST])]) {
      try {
        const s = await connect({ host, port: opts.port ? Number(opts.port) : 22, timeout: 6000 });
        const now = await bootId(s);
        if (now && now !== before) {
          console.log(`Console is back (${Math.round((Date.now() - started) / 1000)} s).`);
          await s.exec(`rm -f ${RESTART_PENDING}`);
          return s;
        }
        s.close();
        if (Date.now() - started > 45000 && !sawDown) throw new Error('The console did not restart. Try: cpkg-installer restart');
      } catch (e) {
        if (/did not restart/.test(e.message)) throw e;
      }
    }
    const waited = Math.round((Date.now() - started) / 1000);
    if (waited - lastNote >= 30) { console.log(`  waiting for the console (${waited} s) ...`); lastNote = waited; }
    if (waited >= 60 && !hinted) {
      hinted = true;
      console.log('  It normally takes 25-40 s. If the TV shows no picture, the console is stuck: unplug its');
      console.log('  power and plug it back in. If the menu is on the TV, Windows has lost the USB link:');
      console.log('  unplug the USB cable and plug it back in. The tool keeps waiting either way.');
    }
    await sleep(3000);
  }
  throw new Error('The console did not come back within 5 minutes. If it hung, unplug its power and plug it back in.');
}

// If the last memboot never got as far as the console coming back (it hung and
// was power-cycled), show its log once, then clear it.
async function reportUnfinishedRestart(shell) {
  const r = await shell.exec(`test -f ${RESTART_PENDING} && cat ${RESTART_LOG} 2>/dev/null`);
  if (r.code !== 0) return;
  const lines = r.stdout.trimEnd().split('\n');
  console.log(`The last restart didn't finish (the console was probably power-cycled). Its log, last ${Math.min(lines.length, 40)} lines:`);
  console.log(lines.slice(-40).map((l) => `  | ${l}`).join('\n'));
  const keep = `/var/lib/cpkg-installer/restart-failed-${Date.now()}.log`;
  await shell.exec(`mv ${RESTART_LOG} ${keep} 2>/dev/null; rm -f ${RESTART_PENDING}`);
  console.log(`(Saved on the console as ${keep}.)\n`);
}

// hakchi's uistart sends the menu TERM and starts the new one at once. On the
// Super Famicom the new one then starts while the old one still holds the
// screen, and fails with error C8. So stop it, wait until nothing uses the
// screen (hakchi's uilist), forcing it after 10 s, then start the menu.
const UI_RESTART = [
  'hakchi uistop',
  'i=0; while [ -n "$(hakchi uilist)" ] && [ $i -lt 10 ]; do sleep 1; i=$((i+1)); done',
  'if [ -n "$(hakchi uilist)" ]; then echo forced; hakchi uikill KILL; sleep 1; fi',
  'echo "waited $i s"',
  'hakchi uistart >/dev/null 2>&1; echo "exit $?"',
].join('; ');

async function uiRestart(shell) {
  console.log('Restarting the menu ...');
  const r = await shell.exec(UI_RESTART);
  const out = r.stdout.trim();
  const waited = (out.match(/waited (\d+) s/) || [])[1];
  if (/forced/.test(out)) console.log(`  (the old menu didn't stop by itself within ${waited} s, so it was ended)`);
  if (!/exit 0/.test(out)) console.log('  (the menu restart reported a problem; restart the console if the menu looks wrong)');
}

async function doRestart(shell, restart, opts) {
  if (restart === 'none') { console.log('No restart needed (the packages say Restart: none).'); return shell; }
  if (opts['no-restart'] || opts.sysroot) {
    console.log(`Skipped the ${restart === 'ui' ? 'menu' : 'console'} restart (--no-restart). Run cpkg-installer restart${restart === 'ui' ? ' --ui' : ''} when you want boot scripts and background programs to start.`);
    return shell;
  }
  if (restart === 'ui') { await uiRestart(shell); return shell; }
  return memboot(shell, opts);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let [cmd, ...args] = opts._;
  if (!cmd || opts.help || cmd === 'help') return console.log(HELP);
  if (cmd === 'version') return console.log(VERSION);
  const log = (s) => console.log(s);

  if (cmd === 'check') {
    if (!args.length) throw new C.UserError('Give one or more .cpkg files or folders');
    if (!C.check(args, log)) process.exitCode = 1;
    return;
  }
  if (cmd === 'build') {
    if (args.length !== 1) throw new C.UserError('Give one folder to build');
    if (!C.build(args[0], opts.out || '.', log, { localNames: require('./repo').remoteNames(require('./repo').loadSources(SETTINGS(), PACKAGES)) })) process.exitCode = 1;
    return;
  }

  if (cmd === 'convert') {
    // No file named: every .hmod in the hmods folder.
    const hmodsDir = path.join(HOME, 'hmods');
    let inputs = args;
    if (!inputs.length) {
      if (!fs.existsSync(hmodsDir)) fs.mkdirSync(hmodsDir, { recursive: true });
      inputs = fs.readdirSync(hmodsDir).filter((n) => /\.hmod$/i.test(n)).sort().map((n) => path.join(hmodsDir, n));
      if (!inputs.length) throw new C.UserError(`No .hmod files to convert: put them in ${hmodsDir}, or name one`);
      log(`Converting ${inputs.length} hmod(s) from ${hmodsDir}`);
    }
    if (opts.id && inputs.length > 1) throw new C.UserError('--id can only be given when converting one hmod');
    const out = opts.out || path.join(HOME, 'packages');
    fs.mkdirSync(out, { recursive: true });
    const ask = process.stdin.isTTY && !opts['no-prompt'];
    let rl = null;
    const question = (q) => {
      if (!rl) {
        const rl0 = require('readline').createInterface({ input: process.stdin, output: process.stdout });
        rl = { question: (x) => new Promise((res) => rl0.question(x, res)), close: () => rl0.close() };
      }
      return rl.question(q);
    };
    const { convert, reportText } = require('./convert');
    const PROMPTS = {
      name: ['name', 'Name (shown in menus)'],
      creator: ['creator', 'Creator (author; the Package ID starts with it)'],
      version: ['version', 'Version (Enter keeps 1.0.0)'],
      category: ['category', 'Category (System, Themes, Cores, Emulators, UI, Tools, Games)'],
      description: ['description', 'Description (one or two sentences)'],
      license: ['license', 'License (an SPDX name such as MIT or GPL-2.0-only)'],
      homepage: ['homepage', 'Homepage (web address)'],
      maintainer: ['maintainer', 'Maintainer ("Name <address>")'],
    };
    const summary = [];
    for (const input of inputs) {
      if (inputs.length > 1) log(`\n===== ${path.basename(input)}`);
      try {
      const copts = {
        out, id: opts.id, console: opts.console, version: opts.version, maintainer: opts.maintainer, fix: opts.fix,
        name: opts.name, creator: opts.creator, category: opts.category, description: opts.description, license: opts.license, homepage: opts.homepage,
      };
      let r = convert(input, copts);
      let again = false;
      // Missing information: asked for, each one can be skipped (left blank).
      if (ask && r.missing.length) {
        log(`${path.basename(input)} doesn't say everything a package needs. Type it in, or press Enter to skip (left blank). Type ! to skip the rest.`);
        for (const m of r.missing) {
          const [key, label] = PROMPTS[m];
          const a = (await question(`  ${label}: `)).trim();
          if (a === '!') break;
          if (a) { copts[key] = a; again = true; }
        }
        log('');
      }
      // Fixes are only made with the user's approval: --fix, or a yes here.
      if (again) {
        const first = r.dir;
        r = convert(input, copts);
        if (first !== r.dir) fs.rmSync(first, { recursive: true, force: true });
        again = false;
      }
      if (!opts.fix && r.fixes.length && ask) {
        const yes = [];
        log(`The converter can fix ${r.fixes.length} thing(s):`);
        for (const f of r.fixes) {
          const a = await question(`\nFIX ${f.n}: ${f.text}\nMake this fix? [y/N] `);
          if (/^y/i.test(a.trim())) yes.push(f.n);
        }
        log('');
        if (yes.length) { copts.fix = yes.join(','); again = true; }
      }
      if (again) {
        const first = r.dir;
        r = convert(input, copts);
        // An answer can change the Package ID: drop the folder the first pass wrote.
        if (first !== r.dir) fs.rmSync(first, { recursive: true, force: true });
      }
      const text = reportText(input, r);
      fs.writeFileSync(path.join(out, `${r.control.Package}.conversion.txt`), text + '\n');
      log(text);
      log(`(Report saved as ${path.join(out, `${r.control.Package}.conversion.txt`)}.)`);
      if (r.report.some((x) => x.level === 'error')) {
        log('\nNot built: fix the errors in the package folder, then run build on it.');
        process.exitCode = 1;
      } else if (!opts['no-build']) {
        log('');
        if (!C.build(r.dir, out, log, { localNames: R.remoteNames(R.loadSources(SETTINGS(), PACKAGES)) })) process.exitCode = 1;
        log('Review the REVIEW lines, edit the package folder if needed, and build it again with: cpkg-installer build');
      }
      const n = (lv) => r.report.filter((x) => x.level === lv).length;
      summary.push(`${path.basename(input).padEnd(34)} ${r.control.Package.padEnd(48)} ${n('error')} error(s), ${n('review')} to review, ${r.fixes.filter((f) => !f.applied).length} fix(es) open`);
      } catch (e) {
        // One hmod that can't be converted doesn't stop the rest.
        log(`Couldn't convert ${path.basename(input)}: ${e.message}`);
        summary.push(`${path.basename(input).padEnd(34)} not converted: ${e.message}`);
        process.exitCode = 1;
      }
    }
    if (inputs.length > 1) {
      log(`\n===== Summary (${inputs.length} hmods)`);
      for (const l of summary) log(l);
      fs.writeFileSync(path.join(out, 'conversion-summary.txt'), summary.join('\n') + '\n');
      log(`(Saved as ${path.join(out, 'conversion-summary.txt')}.)`);
    }
    if (rl) rl.close();
    return;
  }

  // Built packages on the PC: no console needed.
  const builtDir = opts.out || path.join(HOME, 'packages');
  const sources = R.loadSources(SETTINGS(), builtDir);

  if (cmd === 'index') {
    const dir = args[0] || builtDir;
    if (!fs.existsSync(dir)) throw new C.UserError(`${dir} doesn't exist`);
    const entries = R.writeIndex(dir, { commit: opts.commit, releaseBase: opts['release-url'] });
    log(`Wrote ${path.join(dir, 'Packages')} and Packages.gz: ${entries.length} package(s)${opts.commit ? `, built from commit ${opts.commit}` : ''}${opts['release-url'] ? `, files in the releases at ${opts['release-url']}` : ''}`);
    return;
  }
  if (opts.from && !sources.some((s) => s.name === opts.from)) {
    throw new C.UserError(R.noSource(opts.from, sources));
  }
  // Online sources: fetch their indexes first (the cached copy is used if they can't be reached).
  if (['sources', 'search', 'install', 'upgrade'].includes(cmd) && sources.some((s) => s.online)) {
    await R.refreshSources(sources, log);
  }
  if (cmd === 'sources') {
    for (const s of sources) {
      const r = R.readSource(s);
      log(`${s.name.padEnd(12)} ${s.online ? s.url : s.dir}  (${r.packages.length} package(s)${s.local ? ', local builds' : ''}${r.note ? `; ${r.note}` : ''})`);
    }
    log(`(Kept in ${SETTINGS()})`);
    return;
  }
  if (cmd === 'source') {
    const [action, name, dir] = args;
    if (action === 'add') {
      if (!name || !dir) throw new C.UserError('Usage: source add <name> <folder or https://address>');
      if (!/^[a-z0-9][a-z0-9.-]*$/i.test(name) || name === R.LOCAL) throw new C.UserError(`"${name}" can't be a source name (letters, digits, dots and dashes; not "local")`);
      if (sources.some((s) => s.name === name)) throw new C.UserError(`There's already a source called ${name}`);
      if (/^https?:\/\//i.test(dir)) {
        const url = dir.replace(/\/?$/, '/').replace(/\/Packages(\.gz)?\/$/, '/');
        const src = { name, url, dir: path.join(SETTINGS(), 'cache', name), local: false, online: true };
        await R.refreshSources([src], () => {});
        if (src.stale) {
          try { await R.fetchUrl(R.entryUrl(url, 'Packages.gz')); } catch (e) { throw new C.UserError(`Couldn't read the repository's index: ${e.message}\nIs ${url} the folder that holds Packages.gz?`); }
        }
        R.saveSources(SETTINGS(), [...sources, src]);
        log(`Added the source ${name}: ${url} (${R.readSource(src).packages.length} package(s))`);
        return;
      }
      if (!fs.existsSync(dir)) throw new C.UserError(`${dir} doesn't exist`);
      R.saveSources(SETTINGS(), [...sources, { name, dir: path.resolve(dir), local: false }]);
      log(`Added the source ${name}: ${path.resolve(dir)}`);
    } else if (action === 'remove') {
      if (!sources.some((s) => s.name === name && !s.local)) throw new C.UserError(`There's no source called ${name} to remove`);
      const gone = sources.find((s) => s.name === name);
      R.saveSources(SETTINGS(), sources.filter((s) => s.name !== name));
      if (gone.online) fs.rmSync(gone.dir, { recursive: true, force: true }); // its cached index and downloads
      log(`Removed the source ${name}. Packages installed from it stay installed, and stay pinned to it.`);
    } else throw new C.UserError('Usage: source add <name> <folder or https://address> | source remove <name>');
    return;
  }
  const searchRows = (text) => {
    const cat = R.catalog(sources);
    const words = String(text || '').toLowerCase().split(/\s+/).filter(Boolean);
    const latest = new Map();
    for (const p of cat.all) {
      const key = `${p.source}\t${p.name}`;
      if (!latest.has(key) || R.compareVersions(p.version, latest.get(key).version) > 0) latest.set(key, p);
    }
    const rows = [...latest.values()].filter((p) => {
      const hay = `${p.name} ${p.control['Display-Name'] || ''} ${p.control.Description || ''}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    }).sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
    return { rows, notes: cat.notes };
  };
  const showSearch = (rows, inst, origins) => {
    const state = (p) => {
      if (!inst) return null;
      const have = inst[p.name];
      if (!have) return '';
      const from = origins[p.name] || R.LOCAL;
      if (from !== p.source) return `installed from ${from}`;
      const c = R.compareVersions(have.Version, p.version);
      return c === 0 ? 'installed' : c < 0 ? `update (have ${have.Version})` : `installed (${have.Version})`;
    };
    const table = rows.map((p) => [p.name, p.version, p.source, p.control.Console || 'all', ...(inst ? [state(p)] : []), p.control['Display-Name'] || '']);
    const heads = ['Package', 'Version', 'Source', 'Console', ...(inst ? ['On the console'] : []), 'Name'];
    const w = heads.slice(0, -1).map((h, i) => Math.max(h.length, ...table.map((r) => r[i].length)));
    log(heads.map((h, i) => (i < w.length ? h.padEnd(w[i]) : h)).join('  '));
    for (const r of table) log(r.map((v, i) => (i < w.length ? v.padEnd(w[i]) : v)).join('  ').trimEnd());
  };
  if (cmd === 'search' && !opts.check) {
    const { rows, notes } = searchRows(args.join(' '));
    for (const n of notes) log(`note: ${n}`);
    if (!rows.length) { log(args.length ? `Nothing matches "${args.join(' ')}".` : 'The sources have no packages.'); return; }
    showSearch(rows, null);
    log('\n(Add --check, with a console connected, to see what is installed.)');
    return;
  }

  if (cmd === 'list' && opts.built && !opts.check) { C.listBuilt(builtDir, null, log); return; }
  if (cmd === 'clean') {
    if (!args.length && !opts.all) throw new C.UserError('Give the package name(s) to delete from the packages folder, or --all');
    const files = C.builtFiles(builtDir, opts.all ? null : args);
    if (!files.length) throw new C.UserError(`Nothing to delete in ${builtDir}${args.length ? ` for ${args.join(', ')}` : ''}`);
    log(`This deletes from ${builtDir} (not from the console):`);
    for (const f of files) log(`  ${path.basename(f.path)}${f.isDir ? path.sep : ''}`);
    let go = !!opts.yes;
    if (!go && process.stdin.isTTY) {
      const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
      go = /^y/i.test((await new Promise((res) => rl.question('Delete them? [y/N] ', res))).trim());
      rl.close();
    }
    if (!go) { log(opts.yes === undefined && !process.stdin.isTTY ? 'Nothing deleted (add --yes to delete without asking).' : 'Nothing deleted.'); return; }
    for (const f of files) fs.rmSync(f.path, { recursive: true, force: true });
    log(`Deleted ${files.length} item(s). The hmods in the hmods folder are untouched; convert makes them again.`);
    return;
  }

  if (cmd === 'paths' && !opts.scan) {
    const PATHS = require('./paths');
    if (args[0] && !require('./package').CONSOLE_TYPES[args[0]]) throw new C.UserError(`"${args[0]}" isn't a console type`);
    log(PATHS.describe(args[0]));
    return;
  }

  const known = ['search', 'paths', 'setup', 'install', 'upgrade', 'remove', 'list', 'info', 'restart', 'status', 'uninstall-tool', 'run'];
  if (!known.includes(cmd)) throw new C.UserError(`Unknown command "${cmd}". Run: cpkg-installer help`);

  let shell;
  if (opts.sysroot) {
    const { localShell } = require('./local-shell');
    shell = localShell();
  } else {
    shell = await connectConsole(opts);
  }
  try {
    if (!opts.sysroot) await reportUnfinishedRestart(shell);
    const t = await new Target(shell, targetOptions(opts)).init();
    if (t.tookOver) log('(this console was used with ipk-installer, the tool\'s old name: its settings now belong to cpkg-installer)');
    if (cmd === 'setup') {
      await C.setup(t, fs.readFileSync(path.join(HOME, 'console', 'opkg')), log);
    } else if (cmd === 'search') {
      const { rows, notes } = searchRows(args.join(' '));
      for (const n of notes) log(`note: ${n}`);
      showSearch(rows, await t.installed(), await C.getOrigins(t));
    } else if (cmd === 'install' || cmd === 'upgrade') {
      // Names (not files) come from the sources; "upgrade" alone upgrades everything.
      const plan = await R.planInstall({
        upgradeAll: cmd === 'upgrade' && !args.length, args, sources, from: opts.from,
        installed: await t.installed(), origins: await C.getOrigins(t), log,
        confirm: async (question) => {
          if (opts.yes) return true;
          if (!process.stdin.isTTY || opts['no-prompt']) return false;
          const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
          const yes = /^y/i.test((await new Promise((res) => rl.question(`${question} [y/N] `, res))).trim());
          rl.close();
          return yes;
        },
      });
      if (plan.error) throw new C.UserError(plan.error);
      if (plan.nothing) { log(plan.nothing); return; }
      try { await R.fetchPackages(plan.downloads, log); } catch (e) { throw new C.UserError(e.message); }
      args = plan.files;
      opts.pool = opts.repo?.length ? undefined : plan.pool;
      opts.sources = plan.srcMap;
      opts.switch = plan.switches;
      // Files an earlier hmod left in the menu, which these packages would cover.
      const left = await C.findLeftovers(t, args);
      if (left.length) {
        log(`Found ${left.length} file(s) in hakchi's layer at menu paths these packages cover (from an hmod, or one that wasn't fully removed; opkg doesn't own them):`);
        for (const l of left.slice(0, 10)) log(`  ${l.path}  (covered by ${l.pkg})`);
        if (left.length > 10) log(`  … and ${left.length - 10} more`);
        log("While the package is installed it hides them; when it's removed, they show again instead of the menu's own files.");
        let move = !!opts['remove-leftovers'];
        if (!move && process.stdin.isTTY && !opts['no-prompt']) {
          const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
          const a = await new Promise((res) => rl.question('Move them aside (kept in a backup folder on the console)? [y/N] ', res));
          rl.close();
          move = /^y/i.test(a.trim());
        }
        if (move) await C.moveLeftovers(t, left, log);
        else log('Left as they are (--remove-leftovers moves them aside).');
      }
      const r = await C.install(t, args, opts, log);
      log(r.changed.length ? `Done: ${r.changed.join(', ')}` : 'Nothing changed (already installed; use --reinstall to install again).');
      shell = await doRestart(shell, r.restart, opts);
    } else if (cmd === 'remove') {
      if (opts.all) {
        if (args.length) throw new C.UserError('Give package names or --all, not both');
        args = Object.keys(await t.installed()).filter((n) => !C.isBase(n)).sort();
        if (!args.length) { log('No packages installed (the console base stays; uninstall-tool removes it).'); return; }
        log(`This removes every installed package${opts.purge ? ' and its config files, even ones you changed' : ''} (the console base stays):`);
        for (const n of args) log(`  ${n}`);
        let go = !!opts.yes;
        if (!go && process.stdin.isTTY && !opts['no-prompt']) {
          const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
          go = /^y/i.test((await new Promise((res) => rl.question('Remove them? [y/N] ', res))).trim());
          rl.close();
        }
        if (!go) { log('Nothing removed (add --yes to remove without asking).'); return; }
      }
      if (!args.length) throw new C.UserError('Give one or more package names or .cpkg files, or --all');
      const r = await C.remove(t, args, opts, log);
      log(`Removed: ${r.removed.join(', ')}`);
      shell = await doRestart(shell, r.restart, opts);
    } else if (cmd === 'list' && opts.built) {
      await C.listBuilt(builtDir, t, log);
    } else if (cmd === 'list') {
      await C.list(t, log);
    } else if (cmd === 'info') {
      if (args.length !== 1) throw new C.UserError('Give one package name');
      await C.info(t, args[0], log);
    } else if (cmd === 'restart') {
      shell = await doRestart(shell, opts.ui ? 'ui' : 'console', { ...opts, 'no-restart': false });
      if (!opts.ui) {
        const links = await shell.exec('ls /var/content 2>/dev/null | wc -l');
        log(`Content links after the restart: ${links.stdout.trim()}`);
      }
    } else if (cmd === 'status') {
      const type = await t.consoleType();
      log(`Console type: ${type || 'unknown'}`);
      log(`opkg set up: ${(await t.isSetUp()) ? 'yes' : 'no (run setup)'}`);
      log(`Internal storage: ${await t.freeSpace()} on /var/lib`);
      log(`Drive: ${t.driveRoot ? `${t.driveRoot} (${t.driveFs})` : t.media ? `${t.media} mounted, but no hakchi folder on it` : 'none'}`);
      if (await t.isSetUp()) {
        await t.writeConf();
        const inst = await t.installed();
        const by = {};
        for (const f of Object.values(inst)) by[f.dest] = (by[f.dest] || 0) + 1;
        log(`Packages: ${Object.entries(by).map(([d, n]) => `${n} in ${d}`).join(', ') || 'none'}`);
        const old = await C.baseOutdated(t);
        log(old.length
          ? `Console base: out of date (${old.map((x) => `${x.name} ${x.have || 'missing'}, this tool has ${x.want}`).join('; ')}); the next install updates it`
          : `Console base: up to date (${['console-base', `console-${type}`].map((n) => `${n} ${inst[n] && inst[n].Version}`).join(', ')})`);
      }
    } else if (cmd === 'paths') {
      await C.scanPaths(t, opts.out || '.', log);
    } else if (cmd === 'run') {
      if (!args.length) throw new C.UserError('Give a command, in quotes');
      const r = await shell.exec(args.join(' '));
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      process.exitCode = r.code || 0;
    } else if (cmd === 'uninstall-tool') {
      await C.uninstallTool(t, log);
    }
  } finally {
    try { shell.close(); } catch {}
  }
}

main().catch((e) => {
  if (e instanceof C.UserError) console.error(e.message);
  else console.error(`Error: ${e.message}`);
  process.exitCode = 1;
});

module.exports = { parseArgs };
