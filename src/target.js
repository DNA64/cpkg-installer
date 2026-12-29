'use strict';
// One console, reached through a "shell" (SSH, or a local shell in tests).
// Knows the layout from the package format spec:
//   /var/lib/cpkg-installer   the tool's opkg binary, settings and work folders
//   dest root     /                      system packages, database in /var/lib/opkg
//   dest content  /var/lib/packages      content packages when there is no drive
//   dest drive    /media/hakchi/packages content packages on a drive (when mounted)
//   /var/lib/packages/feed               the temporary local feed for one install
// sysroot, media and mountsText let the tests run it all inside a folder on a PC.

const { parseMounts } = require('./policy');
const { tar } = require('./archive');
const { CONSOLE_TYPES } = require('./package');

const TOOL = '/var/lib/cpkg-installer';
// Its names before 0.35.0, when the tool was called ipk-installer.
const OLD_TOOL = '/var/lib/ipk-installer';
const ORIGINS = '/var/lib/opkg/cpkg-installer.origins';
const OLD_ORIGINS = '/var/lib/opkg/ipk-installer.origins';
const CONTENT = '/var/lib/packages';
const FEED = `${CONTENT}/feed`;
const DB = '/var/lib/opkg';

function q(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function parseStatus(text) {
  const pkgs = {};
  for (const block of String(text || '').split(/\n\s*\n/)) {
    const f = {};
    for (const line of block.split('\n')) {
      const m = line.match(/^([\w-]+):\s*(.*)$/);
      if (m) f[m[1]] = m[2];
    }
    // Only fully installed packages: "install ok installed" (or "hold ok installed").
    if (f.Package && / installed$/.test((f.Status || '').trim())) pkgs[f.Package] = f;
  }
  return pkgs;
}

class Target {
  constructor(shell, { sysroot = '/', runner = '', mountsText = null, media, type = null } = {}) {
    this.shell = shell;
    this.sysroot = sysroot.replace(/\/+$/, '') || '/';
    this.runner = runner;
    this.mountsText = mountsText;
    this.mediaOverride = media;
    this.typeOverride = type;
  }

  /** A console path as the shell sees it. */
  sys(p) {
    return this.sysroot === '/' ? p : `${this.sysroot}${p}`;
  }

  async sh(cmd) {
    return this.shell.exec(cmd);
  }

  async init() {
    const text = this.mountsText ?? (await this.sh('cat /proc/mounts')).stdout;
    this.mounts = parseMounts(text);
    let media = this.mediaOverride;
    if (media === undefined) media = this.mounts.some((m) => m.path === '/media') ? '/media' : null;
    this.media = media;
    // hakchi only uses a drive that has a /hakchi folder; so do we.
    this.driveRoot = media && (await this.sh(`test -d ${q(media + '/hakchi')}`)).code === 0 ? `${media}/hakchi/packages` : null;
    if (this.driveRoot) {
      const t = this.mounts.find((m) => m.path === '/media');
      this.driveFs = t ? t.type : 'unknown';
    }
    this.tookOver = await this.takeOver();
    return this;
  }

  /**
   * Take over what ipk-installer (before 0.35.0) kept on the console: its folder,
   * and the record of which source each package came from. Where both exist (an
   * old version was used again since), the new record wins, and only names it
   * doesn't have are added. Nothing is deleted before its contents are moved.
   */
  async takeOver() {
    const [o, n, oo, no] = [OLD_TOOL, TOOL, OLD_ORIGINS, ORIGINS].map((p) => q(this.sys(p)));
    const r = await this.sh(`[ -e ${o} ] || [ -e ${oo} ] || exit 0
if [ -d ${o} ]; then
  if [ ! -e ${n} ]; then mv ${o} ${n} && echo moved
  elif [ -d ${o}/leftovers ]; then mkdir -p ${n}/leftovers && cp -a ${o}/leftovers/. ${n}/leftovers/ && rm -rf ${o} && echo moved
  else rm -rf ${o} && echo moved
  fi
fi
if [ -f ${oo} ]; then
  if [ ! -f ${no} ]; then mv ${oo} ${no} && echo moved
  else awk -F'\\t' 'NR == FNR { have[$1] = 1; next } !($1 in have)' ${no} ${oo} > ${no}.add && cat ${no}.add >> ${no} && rm -f ${no}.add ${oo} && echo moved
  fi
fi`);
    return /moved/.test(r.stdout);
  }

  dests() {
    const d = { root: this.sysroot, content: this.sys(CONTENT) };
    if (this.driveRoot) d.drive = this.driveRoot;
    return d;
  }

  confText() {
    const lines = Object.entries(this.dests()).map(([n, r]) => `dest ${n} ${r}`);
    return [
      ...lines,
      `src/gz local file://${this.sys(FEED)}`,
      `option lists_dir ${this.sys(TOOL + '/lists')}`,
      `option info_dir ${DB}/info`,
      `option status_file ${DB}/status`,
      `option cache_dir ${this.sys(TOOL + '/cache')}`,
      `option tmp_dir ${this.sys(TOOL + '/tmp')}`,
      `option lock_file ${this.sys(TOOL + '/lock')}`,
      'arch all 1',
      'arch classic-armv7 10',
      '',
    ].join('\n');
  }

  async put(dir, entries) {
    await this.shell.putTar(dir, tar(entries));
  }

  async writeConf() {
    await this.put(this.sys(TOOL), [{ path: 'opkg.conf', data: this.confText(), mode: 0o644 }]);
  }

  async opkg(args) {
    const cmd = `${this.runner ? this.runner + ' ' : ''}${q(this.sys(TOOL + '/bin/opkg'))} -f ${q(this.sys(TOOL + '/opkg.conf'))} ${args}`;
    const r = await this.sh(`${cmd} 2>&1`);
    return { code: r.code, out: (r.stdout || '') + (r.stderr || '') };
  }

  async isSetUp() {
    return (await this.sh(`test -x ${q(this.sys(TOOL + '/bin/opkg'))} && test -f ${q(this.sys(DB + '/status'))}`)).code === 0;
  }

  async consoleType() {
    if (this.typeOverride) return this.typeOverride;
    const a = await this.sh(`hakchi eval 'echo "$sftype-$sfregion"' 2>/dev/null`);
    const t = a.stdout.trim();
    if (CONSOLE_TYPES[t]) return t;
    const b = await this.sh('readlink /var/games 2>/dev/null');
    const m = b.stdout.match(/games\/([a-z]+-[a-z]+)/);
    if (m && CONSOLE_TYPES[m[1]]) return m[1];
    return null;
  }

  /** Installed packages in every destination: { name: { Version, dest, ... } }. */
  async installed() {
    const out = {};
    for (const [dest, root] of Object.entries(this.dests())) {
      const r = await this.sh(`cat ${q((root === '/' ? '' : root) + DB + '/status')} 2>/dev/null`);
      for (const [n, f] of Object.entries(parseStatus(r.stdout))) out[n] = { ...f, dest };
    }
    return out;
  }

  /** Packages opkg left part-way (half-installed, unpacked, ...): { name: dest }. */
  async unfinished() {
    const out = {};
    for (const [dest, root] of Object.entries(this.dests())) {
      const r = await this.sh(`cat ${q((root === '/' ? '' : root) + DB + '/status')} 2>/dev/null`);
      for (const block of r.stdout.split(/\n\s*\n/)) {
        const name = (block.match(/^Package:\s*(\S+)/m) || [])[1];
        const status = ((block.match(/^Status:\s*(.*)$/m) || [])[1] || '').trim();
        if (name && status && !/ (installed|not-installed)$/.test(status)) out[name] = dest;
      }
    }
    return out;
  }

  /** The stored control file of an installed package, as text (or null). */
  async controlOf(name, dest) {
    const root = this.dests()[dest];
    if (!root) return null;
    const r = await this.sh(`cat ${q((root === '/' ? '' : root) + DB + '/info/' + name + '.control')} 2>/dev/null`);
    return r.code === 0 ? r.stdout : null;
  }

  /** The stored control fields of every installed package: { name: fields }. */
  async allControls() {
    const { parseControl } = require('./package');
    const inst = await this.installed();
    const out = {};
    for (const [dest, root] of Object.entries(this.dests())) {
      const dir = (root === '/' ? '' : root) + DB + '/info';
      const r = await this.sh(`for f in ${q(dir)}/*.control; do [ -f "$f" ] && { cat "$f"; echo; echo "@@END@@"; }; done 2>/dev/null`);
      for (const block of r.stdout.split('@@END@@')) {
        const f = parseControl(block.trim());
        if (f.Package && inst[f.Package]?.dest === dest) out[f.Package] = { ...f, 'Auto-Installed': inst[f.Package]['Auto-Installed'] };
      }
    }
    return out;
  }

  async fileList(name, dest) {
    const root = this.dests()[dest];
    const r = await this.sh(`cat ${q((root === '/' ? '' : root) + DB + '/info/' + name + '.list')} 2>/dev/null`);
    return r.stdout.split('\n').map((l) => l.split('\t')[0]).filter(Boolean);
  }

  /** Every path opkg owns in the root destination, as console paths. */
  async ownedFiles() {
    const r = await this.sh(`cat ${q(this.sys(DB + '/info'))}/*.list 2>/dev/null`);
    const strip = this.sysroot === '/' ? (p) => p : (p) => (p.startsWith(this.sysroot) ? p.slice(this.sysroot.length) : p);
    return new Set(r.stdout.split('\n').map((l) => l.split('\t')[0]).filter(Boolean).map(strip));
  }

  /** Which of these console paths exist (files, folders or links). */
  async existing(paths) {
    if (!paths.length) return [];
    const dir = this.sys(TOOL + '/tmp');
    await this.put(dir, [{ path: 'paths.txt', data: paths.join('\n') + '\n' }]);
    const R = this.sysroot === '/' ? '' : this.sysroot;
    const r = await this.sh(`while IFS= read -r p; do if [ -e ${q(R)}"$p" ] || [ -L ${q(R)}"$p" ]; then echo "$p"; fi; done < ${q(dir + '/paths.txt')}; rm -f ${q(dir + '/paths.txt')}`);
    return r.stdout.split('\n').filter(Boolean);
  }

  /** Re-link /var/content after installs and removals (console-base's script). */
  async linkContent() {
    const env = [];
    if (this.sysroot !== '/') env.push(`SYSROOT=${q(this.sysroot)}`);
    if (this.driveRoot && this.driveRoot !== '/media/hakchi/packages') env.push(`DRIVE=${q(this.driveRoot)}`);
    const script = this.sys('/usr/lib/console/link-content');
    return this.sh(`test -x ${q(script)} && ${env.join(' ')} sh ${q(script)}`);
  }

  async freeSpace() {
    const r = await this.sh(`df -h ${q(this.sys('/var/lib'))} 2>/dev/null | tail -1`);
    const f = r.stdout.trim().split(/\s+/);
    return f.length >= 4 ? `${f[3]} free of ${f[1]}` : 'unknown';
  }
}

module.exports = { Target, q, parseStatus, TOOL, OLD_TOOL, ORIGINS, OLD_ORIGINS, CONTENT, FEED, DB };
