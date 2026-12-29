'use strict';
// Tests for cpkg-installer. The console tests run the real ARM opkg under
// qemu-arm behind a fake SSH console, inside a folder that stands in for "/".

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const P = require('../src/package');
const C = require('../src/commands');
const { Target } = require('../src/target');
const { connect } = require('../src/ssh-shell');
const { startFakeConsole } = require('./fake-console');

const OPKG = fs.readFileSync(path.join(__dirname, '..', 'console', 'opkg'));
const MOUNTS = fs.readFileSync(path.join(__dirname, 'fixtures', 'mounts-nes.txt'), 'utf8');
const hasQemu = (() => { try { execSync('command -v qemu-arm', { stdio: 'ignore' }); return true; } catch { return false; } })();

function writeTree(dir, files) {
  for (const [p, v] of Object.entries(files)) {
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (typeof v === 'object' && v.link) fs.symlinkSync(v.link, full);
    else fs.writeFileSync(full, v);
  }
}

function control(fields) {
  return Object.entries(fields).map(([k, v]) => `${k}: ${String(v).split('\n').join('\n ')}`).join('\n') + '\n';
}

const BASE = { Architecture: 'all', Maintainer: 'Test <t@example.invalid>', License: 'MIT' };

/** Build sample packages into out/ and return their file paths. */
function samples(top) {
  const src = path.join(top, 'src');
  const out = path.join(top, 'out');
  writeTree(path.join(src, 'hello1'), {
    'CONTROL/control': control({ ...BASE, Package: 'test.hello', Version: '1.0.0', Description: 'Hello 1', Section: 'tools', Console: 'all', 'Display-Name': 'Hello' }),
    'CONTROL/conffiles': '/etc/test-hello.conf\n',
    'usr/bin/test-hello': '#!/bin/sh\necho hello 1\n',
    'etc/test-hello.conf': 'greeting=hi\n',
    'usr/share/test-shared/hello.txt': 'hello\n',
  });
  writeTree(path.join(src, 'hello2'), {
    'CONTROL/control': control({ ...BASE, Package: 'test.hello', Version: '2.0.0', Description: 'Hello 2', Section: 'tools', Console: 'all', Restart: 'ui' }),
    'CONTROL/conffiles': '/etc/test-hello.conf\n',
    'usr/bin/test-hello': '#!/bin/sh\necho hello 2\n',
    'etc/test-hello.conf': 'greeting=hello\n',
    'usr/share/test-shared/hello.txt': 'hello\n',
  });
  writeTree(path.join(src, 'lib'), {
    'CONTROL/control': control({ ...BASE, Package: 'test.lib', Version: '1.0', Description: 'A library', Section: 'system', Console: 'nes' }),
    'usr/share/test-shared/lib.txt': 'lib\n',
  });
  writeTree(path.join(src, 'game'), {
    'CONTROL/control': control({ ...BASE, Package: 'test.game', Version: '0.5', Description: 'Game with content', Section: 'emulators', Console: 'nes, snes', Depends: 'test.lib', 'Data-Paths': '/usr/share/test-game/data' }),
    'usr/bin/test-game': '#!/bin/sh\ncat /usr/share/test-game/data/level.dat\n',
    'usr/share/test-game/data/level.dat': 'LEVEL DATA\n',
    'usr/share/test-game/data/sub/more.dat': 'MORE\n',
  });
  writeTree(path.join(src, 'tmpfile'), {
    'CONTROL/control': control({ ...BASE, Package: 'test.tmpfile', Version: '1', Description: 'Puts a file in /tmp', Section: 'tools', Console: 'all' }),
    'tmp/x.txt': 'x\n',
  });
  writeTree(path.join(src, 'clash'), {
    'CONTROL/control': control({ ...BASE, Package: 'test.clash', Version: '1', Description: 'Overwrites an hmod file', Section: 'tools', Console: 'all' }),
    'usr/bin/from-an-hmod': 'mine\n',
  });
  writeTree(path.join(src, 'refuses'), {
    'CONTROL/control': control({ ...BASE, Package: 'test.refuses', Version: '1', Description: 'preinst says no', Section: 'tools', Console: 'all' }),
    'CONTROL/preinst': '#!/bin/sh\necho "Uninstall the old hmod first."\nexit 1\n',
    'usr/bin/test-refuses': 'x\n',
  });
  writeTree(path.join(src, 'mdonly'), {
    'CONTROL/control': control({ ...BASE, Package: 'test.mdonly', Version: '1', Description: 'Genesis only', Section: 'tools', Console: 'md' }),
    'usr/bin/test-mdonly': 'x\n',
  });
  const log = () => {};
  for (const d of fs.readdirSync(src)) C.build(path.join(src, d), d === 'hello2' ? path.join(top, 'v2') : out, log);
  const f = (n) => path.join(out, n);
  return {
    out,
    hello1: f('test.hello_1.0.0_all.cpkg'),
    hello2: path.join(top, 'v2', 'test.hello_2.0.0_all.cpkg'),
    game: f('test.game_0.5_all.cpkg'),
    tmpfile: f('test.tmpfile_1_all.cpkg'),
    clash: f('test.clash_1_all.cpkg'),
    mdonly: f('test.mdonly_1_all.cpkg'),
    refuses: f('test.refuses_1_all.cpkg'),
  };
}

test('build applies Console and splits Data-Paths into a content package', () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-'));
  const s = samples(top);
  const game = P.readCpkg(fs.readFileSync(s.game));
  assert.strictEqual(game.control.Depends, 'test.lib, console-family-nes | console-family-snes');
  assert.strictEqual(game.control.Recommends, 'test.game-content (= 0.5)');
  assert.strictEqual(game.control['Data-Paths'], undefined);
  const link = game.data.find((e) => e.path === 'usr/share/test-game/data');
  assert.deepStrictEqual([link.type, link.link], ['symlink', '/var/content/test.game-content/usr/share/test-game/data']);
  assert.strictEqual(game.data.find((e) => e.path === 'usr/bin/test-game').mode & 0o111, 0o111, 'programs in usr/bin are executable');
  const content = P.readCpkg(fs.readFileSync(path.join(s.out, 'test.game-content_0.5_all.cpkg')));
  assert.strictEqual(content.control.Section, 'content');
  assert.deepStrictEqual(content.data.filter((e) => e.type === 'file').map((e) => e.path).sort(), [
    'content/test.game-content/usr/share/test-game/data/level.dat',
    'content/test.game-content/usr/share/test-game/data/sub/more.dat',
  ]);
  assert.deepStrictEqual(P.checkPackage(content).filter((i) => i.level === 'error'), []);
  assert.deepStrictEqual(P.checkPackage(game).filter((i) => i.level === 'error'), []);
});

test('checks refuse what the spec forbids', () => {
  const { makeCpkg } = P;
  const ctl = { ...BASE, Package: 'test.bad', Version: '1', Description: 'x', Section: 'content', Console: 'all' };
  const bad = makeCpkg(ctl, { postinst: '#!/bin/sh\r\ntrue\r\n' }, [
    { path: 'content/test.bad/ok.txt', data: Buffer.from('ok') },
    { path: 'content/test.bad/link', link: '/etc' },
    { path: 'usr/bin/elsewhere', data: Buffer.from('x') },
  ]);
  const errs = P.checkPackage(P.readCpkg(bad.cpkg)).filter((i) => i.level === 'error').map((i) => i.text).join('\n');
  assert.match(errs, /content packages can't hold links/);
  assert.match(errs, /may only hold files under \/content\/test.bad/);
  assert.match(errs, /can't have a postinst/);
  assert.match(errs, /CRLF/);
  const arch = makeCpkg({ ...ctl, Section: 'tools', Architecture: 'armhf', Console: 'gameboy' }, {}, [{ path: 'usr/bin/x', data: Buffer.from('x'), mode: 0o4755 }]);
  const errs2 = P.checkPackage(P.readCpkg(arch.cpkg)).filter((i) => i.level === 'error').map((i) => i.text).join('\n');
  assert.match(errs2, /Architecture "armhf"/);
  assert.match(errs2, /Console "gameboy"/);
  assert.match(errs2, /setuid/);
});

test('the whole flow over SSH: setup, install, refusals, upgrade, remove, uninstall', { skip: !hasQemu && 'qemu-arm not installed' }, async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-'));
  const s = samples(top);
  const sysroot = path.join(top, 'sys');
  const media = path.join(top, 'media');
  writeTree(sysroot, { 'usr/bin/from-an-hmod': 'hmod\n', 'var/lib/keep': 'x\n' });
  fs.mkdirSync(path.join(media, 'hakchi'), { recursive: true });
  const before = execSync(`cd '${top}' && find sys media | sort`).toString();

  const fake = await startFakeConsole();
  const shell = await connect({ host: '127.0.0.1', port: fake.port });
  const lines = [];
  const log = (l) => lines.push(l);
  try {
    const t = await new Target(shell, { sysroot, mountsText: MOUNTS, media, type: 'nes-usa' }).init();
    await C.setup(t, OPKG, log);
    let inst = await t.installed();
    assert.deepStrictEqual(Object.keys(inst).sort(), ['console-base', 'console-nes-usa']);
    assert.strictEqual(fs.readFileSync(path.join(sysroot, 'etc/console/type'), 'utf8'), 'nes-usa\n');
    assert.deepStrictEqual(await C.baseOutdated(t), []);
    // An older base on the console (as from 0.1.0) is updated before an install.
    const statusFile = path.join(sysroot, 'var/lib/opkg/status');
    const BV = require('../src/base').BASE_VERSION;
    fs.writeFileSync(statusFile, fs.readFileSync(statusFile, 'utf8').replace(`Package: console-base\nVersion: ${BV}`, 'Package: console-base\nVersion: 0.1.0'));
    assert.deepStrictEqual((await C.baseOutdated(t)).map((x) => [x.name, x.have, x.want]), [['console-base', '0.1.0', BV]]);
    assert.ok(await C.updateBase(t, log));
    assert.strictEqual((await t.installed())['console-base'].Version, BV);
    assert.ok(fs.existsSync(path.join(sysroot, 'usr/lib/console/paths')));
    // A file an earlier hmod left at a menu path a theme package covers.
    const theme = P.makeCpkg({ Package: 'test.theme', Version: '1', Architecture: 'all', Maintainer: 'T <t@example.org>', Description: 'theme' }, {},
      [{ path: 'usr/share/test.theme/resources/sprites/nes.png', data: 'PNG', mode: 0o644 }]);
    const themeFile = path.join(top, theme.fileName);
    fs.writeFileSync(themeFile, theme.cpkg);
    const leftover = path.join(sysroot, 'var/lib/hakchi/rootfs/usr/share/clover-ui/resources/sprites/nes.png');
    fs.mkdirSync(path.dirname(leftover), { recursive: true });
    fs.writeFileSync(leftover, 'OLD');
    assert.deepStrictEqual(await C.findLeftovers(t, [themeFile]), [{ pkg: 'test.theme', path: '/usr/share/clover-ui/resources/sprites/nes.png' }]);
    const backup = await C.moveLeftovers(t, await C.findLeftovers(t, [themeFile]), log);
    assert.ok(!fs.existsSync(leftover));
    assert.strictEqual(fs.readFileSync(path.join(sysroot, backup, 'usr/share/clover-ui/resources/sprites/nes.png'), 'utf8'), 'OLD');
    assert.deepStrictEqual(await C.findLeftovers(t, [themeFile]), []);
    fs.rmSync(path.join(sysroot, 'var/lib/hakchi'), { recursive: true });
    // A config file (conffiles) already on the console is kept, not a clash.
    fs.writeFileSync(path.join(sysroot, 'etc/test-keep.conf'), 'USER\n');
    const kp = P.makeCpkg({ Package: 'test.keep', Version: '1', Architecture: 'all', Maintainer: 'T <t@example.org>', Description: 'keep', Console: 'all' }, { conffiles: '/etc/test-keep.conf\n' },
      [{ path: 'etc/test-keep.conf', data: 'DEFAULT\n', mode: 0o644 }]);
    const kpFile = path.join(top, kp.fileName);
    fs.writeFileSync(kpFile, kp.cpkg);
    await C.install(t, [kpFile], {}, log);
    assert.strictEqual(fs.readFileSync(path.join(sysroot, 'etc/test-keep.conf'), 'utf8'), 'USER\n', 'the user\'s copy wins');
    assert.ok((await t.installed())['test.keep']);
    await C.remove(t, ['test.keep'], {}, log);
    fs.rmSync(path.join(sysroot, 'etc/test-keep.conf'), { force: true });
    fs.rmSync(path.join(sysroot, 'etc/test-keep.conf-opkg'), { force: true });

    // Refused: a file in /tmp, a file an hmod put there, a package for another console.
    for (const [file, why] of [[s.tmpfile, /\/tmp/], [s.clash, /would overwrite 1 file/], [s.mdonly, /made for md/]]) {
      lines.length = 0;
      await assert.rejects(C.install(t, [file], {}, log), /Nothing was installed/);
      assert.match(lines.join('\n'), why);
    }
    assert.strictEqual(fs.readFileSync(path.join(sysroot, 'usr/bin/from-an-hmod'), 'utf8'), 'hmod\n');

    // A preinst that refuses: opkg leaves the package half-installed; the tool clears it.
    lines.length = 0;
    await assert.rejects(C.install(t, [s.refuses], {}, log), /Not installed: test.refuses/);
    assert.match(lines.join('\n'), /Uninstall the old hmod first/);
    assert.match(lines.join('\n'), /Cleaned up what opkg left part-way: test.refuses/);
    assert.ok(!(await t.installed())['test.refuses']);
    assert.deepStrictEqual(await t.unfinished(), {});
    assert.ok(!fs.existsSync(path.join(sysroot, 'usr/bin/test-refuses')));

    // Install: the game pulls test.lib and its content from the repo folder.
    const r = await C.install(t, [s.hello1, s.game], { repo: [s.out] }, log);
    assert.deepStrictEqual(r.changed.sort(), ['test.game', 'test.game-content', 'test.hello', 'test.lib']);
    inst = await t.installed();
    assert.strictEqual(inst['test.game-content'].dest, 'drive');
    assert.strictEqual(inst['test.lib']['Auto-Installed'], 'yes');
    assert.ok(fs.existsSync(path.join(media, 'hakchi/packages/content/test.game-content/usr/share/test-game/data/level.dat')));
    assert.strictEqual(fs.readlinkSync(path.join(sysroot, 'var/content/test.game-content')), path.join(media, 'hakchi/packages/content/test.game-content'));
    assert.strictEqual(fs.readFileSync(path.join(sysroot, 'var/content/test.game-content/usr/share/test-game/data/level.dat'), 'utf8'), 'LEVEL DATA\n');
    assert.deepStrictEqual(fs.readdirSync(path.join(sysroot, 'var/lib/cpkg-installer/cache')), [], 'no cached packages left on internal storage');
    assert.ok(!fs.existsSync(path.join(sysroot, 'var/lib/packages/feed')), 'the local feed is deleted');
    assert.match(fs.readFileSync(path.join(sysroot, 'var/lib/opkg/info/test.hello.readme.md'), 'utf8'), /^---\nName:/, 'opkg keeps the readme');

    // Upgrade keeps an edited config file and asks for a menu restart.
    fs.writeFileSync(path.join(sysroot, 'etc/test-hello.conf'), 'greeting=edited\n');
    const mark = lines.length;
    const up = await C.install(t, [s.hello2], {}, log);
    assert.doesNotMatch(lines.slice(mark).join('\n'), /obsolete|remove_obsolesced/, 'an upgrade has no obsolete-file errors');
    // Upgrading a package with links and a config file (like wpa-supplicant).
    for (const v of ['1.0.0', '1.0.1']) {
      const lp = path.join(top, `links-${v}`);
      fs.rmSync(lp, { recursive: true, force: true });
      fs.mkdirSync(path.join(lp, 'CONTROL'), { recursive: true });
      fs.mkdirSync(path.join(lp, 'etc/test-links'), { recursive: true });
      fs.mkdirSync(path.join(lp, 'etc/test-links-d'), { recursive: true });
      fs.writeFileSync(path.join(lp, 'CONTROL/control'), `Package: test.links\nVersion: ${v}\nArchitecture: all\nMaintainer: T <t@example.org>\nDescription: links\nConsole: all\n`);
      fs.writeFileSync(path.join(lp, 'CONTROL/conffiles'), '/etc/test-links/a.conf\n');
      fs.writeFileSync(path.join(lp, 'CONTROL/symlinks'), 'etc/test-links-d/a -> ../test-links/a.sh\n');
      fs.writeFileSync(path.join(lp, 'etc/test-links/a.conf'), 'x\n');
      fs.writeFileSync(path.join(lp, 'etc/test-links/a.sh'), '#!/bin/sh\n');
      const m2 = lines.length;
      const out = path.join(top, `links-out-${v}`);
      fs.mkdirSync(out, { recursive: true });
      C.build(lp, out, () => {});
      if (v === '1.0.1') fs.writeFileSync(path.join(sysroot, 'etc/test-links/a.conf'), 'edited\n');
      await C.install(t, [path.join(out, `test.links_${v}_all.cpkg`)], {}, log);
      assert.doesNotMatch(lines.slice(m2).join('\n'), /obsolete|remove_obsolesced/);
      assert.doesNotMatch(fs.readFileSync(path.join(sysroot, 'var/lib/opkg/info/test.links.list'), 'utf8'), new RegExp(`^${sysroot}\\t`, 'm'), 'the root is not in the file list');
    }
    assert.strictEqual(fs.readFileSync(path.join(sysroot, 'etc/test-links/a.conf'), 'utf8'), 'edited\n', 'the edited config file is kept');
    assert.strictEqual(fs.readlinkSync(path.join(sysroot, 'etc/test-links-d/a')), '../test-links/a.sh');
    await C.remove(t, ['test.links'], {}, log);
    // Pinning: installed from a source, a local build of it is refused.
    const mhrDir = path.join(top, 'mhr');
    fs.mkdirSync(mhrDir, { recursive: true });
    const pin = (v) => P.makeCpkg({ Package: 'test.pin', Version: v, Architecture: 'all', Maintainer: 'T <t@example.org>', Description: 'pin', Console: 'all' }, {}, [{ path: 'usr/share/test-pin/a', data: v, mode: 0o644 }]);
    const p1 = pin('1.0'); fs.writeFileSync(path.join(mhrDir, p1.fileName), p1.cpkg);
    const p2 = pin('1.1'); fs.writeFileSync(path.join(top, p2.fileName), p2.cpkg);
    await C.install(t, [path.join(mhrDir, p1.fileName)], { sources: new Map([[path.resolve(mhrDir, p1.fileName), 'mhr']]) }, log);
    assert.strictEqual((await C.getOrigins(t))['test.pin'], 'mhr');
    assert.strictEqual((await C.getOrigins(t))['test.hello'], 'local', 'a file installed directly is a local build');
    await assert.rejects(C.install(t, [path.join(top, p2.fileName)], {}, log), /Nothing was installed|not installed|refus|test\.pin/i);
    assert.ok(lines.join('\n').includes('test.pin is installed from mhr, so a local build can\'t replace it'));
    assert.strictEqual((await t.installed())['test.pin'].Version, '1.0');
    await C.remove(t, ['test.pin'], {}, log);
    assert.ok(!('test.pin' in (await C.getOrigins(t))));
    // Covers: two themes changing the same menu file can't both be installed,
    // unless a theme manager (Theme Selector) applies the themes.
    const mkTheme = (n) => {
      const b = P.makeCpkg({ Package: n, Version: '1', Architecture: 'all', Maintainer: 'T <t@example.org>', Description: n, Console: 'all', Covers: '$CONSOLE_UI/resources/sprites/nes.png' }, {}, [{ path: `usr/share/themes/nes/${n}/resources/sprites/nes.png`, data: n, mode: 0o644 }]);
      const f = path.join(top, b.fileName); fs.writeFileSync(f, b.cpkg); return f;
    };
    const ta = mkTheme('test.theme-a');
    const tb = mkTheme('test.theme-b');
    await C.install(t, [ta], {}, log);
    const m3 = lines.length;
    await assert.rejects(C.install(t, [tb], {}, log), /Nothing was installed/);
    assert.match(lines.slice(m3).join('\n'), /test\.theme-a also changes sprites\/nes\.png\. Remove it first \(cpkg-installer remove test\.theme-a\)/);
    fs.mkdirSync(path.join(sysroot, 'etc/preinit.d'), { recursive: true });
    fs.writeFileSync(path.join(sysroot, 'etc/preinit.d/b8024_themeselector'), 'themeSelector(){ :; }\n');
    await C.install(t, [tb], {}, log);
    assert.ok((await t.installed())['test.theme-b'], 'side by side with a theme manager');
    await C.remove(t, ['test.theme-a', 'test.theme-b'], {}, log);
    fs.rmSync(path.join(sysroot, 'etc/preinit.d/b8024_themeselector'));
    for (const d of ['etc/preinit.d', 'usr/share/themes']) { try { fs.rmdirSync(path.join(sysroot, d)); } catch { /* not empty or gone */ } }
    // A virtual dependency (Options Menu and its add-ons): the provider can't be
    // removed from under an add-on; removed together, the add-on goes first.
    const mk = (ctl, file, data = 'x') => {
      const b = P.makeCpkg({ Version: '1', Architecture: 'all', Maintainer: 'T <t@example.org>', Description: 'x', Console: 'all', ...ctl }, {}, [{ path: file, data, mode: 0o644 }]);
      const f = path.join(top, b.fileName); fs.writeFileSync(f, b.cpkg); return f;
    };
    const om = mk({ Package: 'test.om', Provides: 'options-menu' }, 'etc/test-om/menu');
    const addon = mk({ Package: 'test.om-addon', Depends: 'options-menu' }, 'etc/test-om-addon/addon');
    await C.install(t, [om, addon], {}, log);
    await assert.rejects(C.remove(t, ['test.om'], {}, log), /test\.om is needed by test\.om-addon\. Remove them together: cpkg-installer remove test\.om-addon test\.om/);
    assert.ok((await t.installed())['test.om'], 'still installed after the refusal');
    const both = await C.remove(t, ['test.om', 'test.om-addon'], {}, log);
    assert.deepStrictEqual(both.removed.sort(), ['test.om', 'test.om-addon']);
    // A console used with the tool's old name: folder and origins taken over.
    {
      const lib = path.join(sysroot, 'var/lib');
      const org = path.join(lib, 'opkg/cpkg-installer.origins');
      const before = fs.existsSync(org) ? fs.readFileSync(org, 'utf8') : null;
      fs.writeFileSync(org, 'a.one\tlocal\n');
      fs.renameSync(path.join(lib, 'cpkg-installer'), path.join(lib, 'ipk-installer'));
      fs.renameSync(org, path.join(lib, 'opkg/ipk-installer.origins'));
      assert.strictEqual(await t.takeOver(), true);
      assert.ok(await t.isSetUp(), 'opkg moved along');
      assert.deepStrictEqual({ ...(await C.getOrigins(t)) }, { 'a.one': 'local' });
      // The old version used again: the new record wins, missing names are added.
      fs.mkdirSync(path.join(lib, 'ipk-installer/leftovers/x'), { recursive: true });
      fs.writeFileSync(path.join(lib, 'ipk-installer/leftovers/x/f'), 'x');
      fs.writeFileSync(path.join(lib, 'opkg/ipk-installer.origins'), 'a.one\tother\nb.two\ttest\n');
      assert.strictEqual(await t.takeOver(), true);
      assert.deepStrictEqual({ ...(await C.getOrigins(t)) }, { 'a.one': 'local', 'b.two': 'test' });
      assert.ok(fs.existsSync(path.join(lib, 'cpkg-installer/leftovers/x/f')));
      assert.ok(!fs.existsSync(path.join(lib, 'ipk-installer')) && !fs.existsSync(path.join(lib, 'opkg/ipk-installer.origins')));
      assert.strictEqual(await t.takeOver(), false);
      fs.rmSync(path.join(lib, 'cpkg-installer/leftovers'), { recursive: true });
      if (before === null) fs.rmSync(org); else fs.writeFileSync(org, before);
    }
    // Edited config files: kept by remove, deleted by remove --purge.
    {
      const file = (v, extra = []) => {
        const b = P.makeCpkg({ Package: 'test.purge', Version: v, Architecture: 'all', Maintainer: 'T <t@example.org>', Description: 'x', Console: 'all' },
          { conffiles: '/etc/test-purge/a.conf\n' }, [{ path: 'etc/test-purge/a.conf', data: `default ${v}\n`, mode: 0o644 }, ...extra]);
        const f = path.join(top, b.fileName); fs.writeFileSync(f, b.cpkg); return f;
      };
      const dir = path.join(sysroot, 'etc/test-purge');
      const conf = path.join(dir, 'a.conf');
      const lines = []; const say = (m) => { lines.push(m); log(m); };
      await C.install(t, [file('1')], {}, log);
      fs.writeFileSync(conf, 'mine\n');
      await C.install(t, [file('2')], {}, log);
      assert.ok(fs.existsSync(`${conf}-opkg`), 'the new default is beside the edited file');
      const r1 = await C.remove(t, ['test.purge'], {}, say);
      assert.deepStrictEqual(r1.kept.sort(), ['/etc/test-purge/a.conf', '/etc/test-purge/a.conf-opkg']);
      assert.match(lines.join('\n'), /Kept the config file\(s\) you changed: .*a\.conf/);
      await C.install(t, [file('2')], {}, log);
      assert.strictEqual(fs.readFileSync(conf, 'utf8'), 'mine\n');
      fs.writeFileSync(path.join(sysroot, 'etc/unrelated.conf'), 'x');
      const r2 = await C.remove(t, ['test.purge'], { purge: true }, say);
      assert.deepStrictEqual(r2.kept, []);
      assert.ok(!fs.existsSync(dir), 'config files and the emptied folder are gone');
      assert.ok(fs.existsSync(path.join(sysroot, 'etc/unrelated.conf')));
      fs.rmSync(path.join(sysroot, 'etc/unrelated.conf'));
      await C.install(t, [file('2')], {}, log);
      assert.strictEqual(fs.readFileSync(conf, 'utf8'), 'default 2\n', 'a reinstall starts fresh');
      // Unchanged: opkg deletes it, nothing to report.
      assert.deepStrictEqual((await C.remove(t, ['test.purge'], {}, log)).kept, []);
      assert.ok(!fs.existsSync(dir));
    }
    // From an online source: downloaded, checked, installed, pinned to it.
    {
      const http = require('http');
      const R = require('../src/repo');
      const web = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-web2-'));
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-home2-'));
      const w = P.makeCpkg({ Package: 'test.web', Version: '1', Architecture: 'all', Maintainer: 'T <t@example.org>', Description: 'x', Console: 'all' }, {}, [{ path: 'etc/test-web/f', data: 'web', mode: 0o644 }]);
      fs.writeFileSync(path.join(web, w.fileName), w.cpkg);
      R.writeIndex(web);
      const server = http.createServer((req, res) => {
        const f = path.join(web, decodeURIComponent(req.url.slice(1)));
        if (fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200); res.end(fs.readFileSync(f)); } else { res.writeHead(404); res.end(); }
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      try {
        R.saveSources(home, [{ name: 'web', url: `http://127.0.0.1:${server.address().port}/`, online: true }]);
        const sources = R.loadSources(home);
        await R.refreshSources(sources);
        const plan = await R.planInstall({ args: ['test.web'], sources, installed: await t.installed(), origins: await C.getOrigins(t) });
        await R.fetchPackages(plan.downloads);
        await C.install(t, plan.files, { pool: plan.pool, sources: plan.srcMap }, log);
        assert.strictEqual(fs.readFileSync(path.join(sysroot, 'etc/test-web/f'), 'utf8'), 'web');
        assert.strictEqual((await C.getOrigins(t))['test.web'], 'web', 'pinned to the online source');
        await C.remove(t, ['test.web'], {}, log);
      } finally { server.close(); }
    }
    // A leftover identical to the package's copy (outside the root overlay) is
    // taken over; a different one is still refused.
    const flagDir = path.join(sysroot, 'var/lib/test-flags');
    fs.mkdirSync(flagDir, { recursive: true });
    fs.writeFileSync(path.join(flagDir, 'same.txt'), '1');
    const sameP = mk({ Package: 'test.same' }, 'var/lib/test-flags/same.txt', '1');
    await C.install(t, [sameP], {}, log);
    assert.ok((await t.installed())['test.same'], 'identical leftover taken over');
    await C.remove(t, ['test.same'], {}, log);
    fs.mkdirSync(flagDir, { recursive: true });
    fs.writeFileSync(path.join(flagDir, 'diff.txt'), 'different');
    const diffP = mk({ Package: 'test.diff' }, 'var/lib/test-flags/diff.txt', '1');
    await assert.rejects(C.install(t, [diffP], {}, log), /Nothing was installed/);
    fs.rmSync(flagDir, { recursive: true, force: true });
    for (const f of ['etc/test-links', 'etc/test-links-d']) fs.rmSync(path.join(sysroot, f), { recursive: true, force: true });
    assert.deepStrictEqual(up, { restart: 'console', changed: ['test.hello'] });
    assert.strictEqual(fs.readFileSync(path.join(sysroot, 'usr/bin/test-hello'), 'utf8'), '#!/bin/sh\necho hello 2\n');
    assert.strictEqual(fs.readFileSync(path.join(sysroot, 'etc/test-hello.conf'), 'utf8'), 'greeting=edited\n');

    // Remove the game: its content goes too; test.lib only with autoremove.
    const rm1 = await C.remove(t, [s.game], {}, log); // by file: its Package field names it
    assert.deepStrictEqual(rm1.removed.sort(), ['test.game', 'test.game-content']);
    assert.ok(!fs.existsSync(path.join(sysroot, 'var/content/test.game-content')));
    assert.ok((await t.installed())['test.lib']);
    await assert.rejects(C.remove(t, ['console-base'], {}, log), /part of the console base/);

    // test.hello and test.lib share /usr/share/test-shared: removed together, the folder must go.
    fs.unlinkSync(path.join(sysroot, 'etc/test-hello.conf'));
    fs.rmSync(path.join(sysroot, 'etc/test-hello.conf-opkg'), { force: true });
    await C.remove(t, ['no-such-folder/test.hello_2.0.0_all.cpkg', 'test.lib'], {}, log); // a missing file: name from the file name
    assert.ok(!fs.existsSync(path.join(sysroot, 'usr/share/test-shared')), 'shared folder removed');

    await C.uninstallTool(t, log);
    const after = execSync(`cd '${top}' && find sys media | sort`).toString();
    assert.strictEqual(after, before, 'the console is back as it was');
  } finally {
    shell.close();
    fake.close();
  }
});

test('convert turns an hmod into a package folder and flags what needs review', () => {
  const { convert, reportText } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv-'));
  const readme = '---\nName: Dark Menu\nCreator: Some Body\nCategory: Themes\nVersion: 2023-01-05\n---\n\n# Dark Menu\n\n![shot](https://example.com/a.png)\n\nA darker menu for the SNES Classic.\n\nhttps://example.com/darkmenu\n';
  const hmod = (extra = []) => gzip(tar([
    { path: 'readme.md', data: readme },
    { path: 'notes.txt', data: 'old notes\n' },
    { path: 'install', data: 'cp extra "$rootfs/etc/"\r\nreturn 0\r\n' },
    { path: 'uninstall', data: 'no-uninstall\n' },
    { path: 'usr/share/ui/snes-usa/resources/dark.png', data: 'PNG' },
    { path: 'bin/dark-tool', data: '#!/bin/sh\r\necho dark\r\n', mode: 0o644 },
    { path: 'etc/preinit.d/p8000_darkmenu', data: 'dark(){\n  mount_bind "$mountpoint/etc/x" "$mountpoint/etc/y"\n}\ndark\n', mode: 0o644 },
    ...extra,
  ]));
  fs.writeFileSync(path.join(top, 'dark_menu.hmod'), hmod());
  const r = convert(path.join(top, 'dark_menu.hmod'), { out: path.join(top, 'out') });
  const text = reportText('dark_menu.hmod', r);
  assert.strictEqual(r.control.Package, 'some-body.dark-menu');
  assert.strictEqual(r.control.Version, '20230105');
  assert.strictEqual(r.control.Section, 'themes');
  assert.strictEqual(r.control.Console, 'snes-usa');
  assert.strictEqual(r.control.Restart, 'console');
  assert.strictEqual(r.control.Homepage, 'https://example.com/darkmenu');
  assert.match(r.control.Description, /^Dark Menu\nA darker menu for the SNES Classic\./);
  assert.match(text, /REVIEW {2}Package some-body.dark-menu: suggested/);
  assert.match(text, /REVIEW {2}the hmod's install script/);
  assert.match(text, /uninstall only says no-uninstall/);
  assert.ok(!r.report.some((x) => x.level === 'error'), text);
  const d = r.dir;
  assert.ok(!fs.existsSync(path.join(d, 'notes.txt')) && !fs.existsSync(path.join(d, 'readme.md')) && !fs.existsSync(path.join(d, 'install')));
  assert.ok(!fs.existsSync(path.join(d, 'etc/preinit.d')), 'preinit scripts are not installed where hakchi would also run them');
  assert.strictEqual(fs.readFileSync(path.join(d, 'CONTROL/hmod-install.orig'), 'utf8'), 'cp extra "$rootfs/etc/"\nreturn 0\n');
  const hook = fs.readFileSync(path.join(d, 'etc/console/boot.d/50-some-body.dark-menu'), 'utf8');
  assert.match(hook, /source \/etc\/preinit\nscript_init\nhmod_preinit\(\)\{\ndark\(\)\{/);
  assert.match(hook, /\}\nhmod_preinit\nexit 0\n$/);
  assert.strictEqual(fs.statSync(path.join(d, 'etc/console/boot.d/50-some-body.dark-menu')).mode & 0o777, 0o755);
  assert.strictEqual(fs.readFileSync(path.join(d, 'bin/dark-tool'), 'utf8'), '#!/bin/sh\necho dark\n', 'CRLF fixed in scripts');
  assert.strictEqual(fs.statSync(path.join(d, 'bin/dark-tool')).mode & 0o777, 0o755, 'bin/ made executable as hakchi does');
  // It builds into a package that passes the checks.
  const built = P.buildFolder(d);
  assert.strictEqual(built.length, 1);
  const pkg = P.readCpkg(built[0].cpkg);
  assert.deepStrictEqual(P.checkPackage(pkg).filter((i) => i.level === 'error'), []);
  assert.strictEqual(pkg.control.Depends, 'console-snes-usa');
  // --id/--console/--version are taken as given; refused paths are errors.
  fs.writeFileSync(path.join(top, 'dark_menu.hmod'), hmod([{ path: 'usr/share/games/CLV-X/x', data: 'x' }, { path: 'tmp/t', data: 't' }]));
  const r2 = convert(path.join(top, 'dark_menu.hmod'), { out: path.join(top, 'out'), id: 'dna64.dark-menu', console: 'snes', version: '1.2' });
  assert.deepStrictEqual([r2.control.Package, r2.control.Console, r2.control.Version], ['dna64.dark-menu', 'snes', '1.2']);
  const errs = r2.report.filter((x) => x.level === 'error').map((x) => x.text).join('\n');
  assert.match(errs, /usr\/share\/games\/CLV-X\/x: the games folder/);
  assert.match(errs, /\/tmp\/t:/);
});

test('convert follows a simple install script that places the files itself', () => {
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv2-'));
  fs.writeFileSync(path.join(top, 'gb_theme.hmod'), gzip(tar([
    { path: 'readme.md', data: '\r\n---\r\nName: GB Theme\r\nCreator: Someone\r\nCategory: Themes\r\nVersion: 0.1\r\n---\r\n-----\r\nNot for the NES.\r\n' },
    { path: 'install', data: 'copy "$transferpath/p7777_gb" "$preinitpath"\nmkdir -p "$rootfs/usr/share/clover-ui/x/"\ncopy "$transferpath/packed.png" "$rootfs/usr/share/clover-ui/x/packed.png"\ncfg_gb_enabled=\'y\'\nrm -f "$preinitpath/p7000_old_gb"\nreturn 1\n' },
    { path: 'uninstall', data: 'rm -f "$preinitpath/p7777_gb"\nrm -f "$rootfs/usr/share/clover-ui/x/packed.png"\nunset cfg_gb_enabled\n' },
    { path: 'p7777_gb', data: 'if [ "$cfg_gb_enabled" == "y" ]; then\r\n  overmount "/usr/share/clover-ui/x/packed.png" "/usr/share/ui/$r/packed.png"\r\nfi\r\n' },
    { path: 'packed.png', data: 'PNG' },
    { path: 'unused.png', data: 'PNG2' },
  ])));
  const r = convert(path.join(top, 'gb_theme.hmod'), { out: path.join(top, 'out'), id: 'someone.gb-theme' });
  const errs = r.report.filter((x) => x.level === 'error');
  assert.deepStrictEqual(errs, []);
  const text = r.report.map((x) => x.text).join('\n');
  assert.match(text, /install script understood/);
  assert.match(text, /left out unused.png/);
  assert.match(text, /front matter isn't at the very top/);
  assert.strictEqual(r.control['Display-Name'], 'GB Theme');
  assert.strictEqual(r.control.Console, 'snes', '/usr/share/ui in a script means the SNES, even with clover-ui files');
  assert.strictEqual(r.control.Restart, 'console');
  assert.match(r.control.Description, /^GB Theme\nNot for the NES\./);
  const d = r.dir;
  assert.ok(fs.existsSync(path.join(d, 'usr/share/clover-ui/x/packed.png')));
  assert.ok(!fs.existsSync(path.join(d, 'packed.png')) && !fs.existsSync(path.join(d, 'unused.png')) && !fs.existsSync(path.join(d, 'p7777_gb')));
  const hook = fs.readFileSync(path.join(d, 'etc/console/boot.d/50-someone.gb-theme'), 'utf8');
  assert.match(hook, /cfg_gb_enabled='y'\nhmod_preinit\(\)\{\nif \[/);
  assert.ok(!hook.includes('\r'));
  const preinst = fs.readFileSync(path.join(d, 'CONTROL/preinst'), 'utf8');
  assert.match(preinst, /for f in "\/etc\/preinit.d\/p7000_old_gb"; do/);
  assert.match(text, /uninstall only removed the hmod's files and settings/);
  const pkg = P.readCpkg(P.buildFolder(d)[0].cpkg);
  assert.deepStrictEqual(P.checkPackage(pkg).filter((i) => i.level === 'error'), []);
  assert.ok(pkg.controlFiles.preinst);
});

test('the console path database finds near misses, missing paths and each console\'s menu', () => {
  const PATHS = require('../src/paths');
  assert.deepStrictEqual(PATHS.checkUiPath('snes', 'resources/layout/asset/sprites/wallpaper/wall.png'),
    { status: 'near', fix: 'resources/layout/asset/sprite/wallpaper/wall.png', wrong: 'sprites', right: 'sprite' });
  assert.strictEqual(PATHS.checkUiPath('snes', 'resources/sprites/packed.png').status, 'known');
  assert.strictEqual(PATHS.checkUiPath('nes', 'resources/sprites/packed.png').status, 'missing');
  assert.strictEqual(PATHS.checkUiPath('snes', 'resources/sounds/hvc/bgm_home.wav').status, 'known');
  assert.strictEqual(PATHS.checkUiPath('nes', 'resources/strings/usa_en/strings.lng').fix, 'resources/strings/usa_en/strings.json');
  assert.strictEqual(PATHS.checkUiPath('snes', 'resources/layout/asset/sprite/wallpaper/pole05.png').status, 'missing', 'a new file, not a near miss');
  assert.deepStrictEqual(PATHS.typesForDir('/usr/share/ui/shvc'), ['snes-jpn']);
  // /usr/lib/console/paths gives each console its menu folder.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-paths-'));
  fs.writeFileSync(path.join(dir, 'paths'), PATHS.pathsScript().replaceAll('/etc/console/type', `${dir}/type`));
  for (const [type, ui, fam] of [['snes-jpn', '/usr/share/ui/shvc', 'snes'], ['snes-usa', '/usr/share/ui/snes-usa', 'snes'], ['nes-eur', '/usr/share/clover-ui', 'nes'], ['md-usa', '', 'md']]) {
    fs.writeFileSync(path.join(dir, 'type'), `${type}\n`);
    assert.strictEqual(execSync(`sh -c '. ${dir}/paths; echo "$CONSOLE_UI|$CONSOLE_FAMILY"'`).toString().trim(), `${ui}|${fam}`);
  }
  const { basePackages } = require('../src/base');
  const base = P.readCpkg(basePackages('snes-jpn')[0].cpkg);
  assert.ok(base.data.some((e) => e.path === 'usr/lib/console/paths'));
});

// A theme like "SMW Ghost House": files kept in clover-ui, bind-mounted onto
// /usr/share/ui/$regiondir, which hakchi makes from its console code.
function ghostHouse(top) {
  const { tar, gzip } = require('../src/archive');
  const file = path.join(top, 'ghost.hmod');
  const ov = (p) => `overmount "/usr/share/clover-ui/resources/${p}" "/usr/share/ui/$regiondir/resources/${p}"`;
  fs.writeFileSync(file, gzip(tar([
    { path: 'readme.md', data: '---\nName: Ghost\nCreator: Some One (aka SO)\nCategory: Themes\nVersion: 0.2\n---\nA theme.\n' },
    { path: 'install', data: [
      'local savepath=$mountpoint/var/lib/clover/profiles/0',
      'copy "$transferpath/p9998_ghost" "$preinitpath"',
      'copy "$transferpath/p9999_ghost_debug" "$preinitpath"',
      'copy "$transferpath/packed.png" "$rootfs/usr/share/clover-ui/resources/sprites/packed.png"',
      'copy "$transferpath/wall.png" "$rootfs/usr/share/clover-ui/resources/layout/asset/sprites/wallpaper/wall.png"',
      'copy "$transferpath/patch" "$savepath/x.txt"',
      'unset cfg_other_mod', "cfg_ghost='y'", 'return 1', ''].join('\n') },
    { path: 'p9998_ghost', data: ['softwareCheck', 'regiondir="${sftype}-${sfregion}"', ov('sprites/packed.png'), ov('layout/asset/sprites/wallpaper/wall.png'), ''].join('\n') },
    { path: 'p9999_ghost_debug', data: 'echo debug > /tmp/x\n' },
    { path: 'packed.png', data: 'PNG' },
    { path: 'wall.png', data: 'PNG' },
    { path: 'patch', data: '1' },
  ])));
  return file;
}

test('convert checks menu paths and proposes fixes, made only when asked', () => {
  const { convert, reportText } = require('../src/convert');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv3-'));
  const file = ghostHouse(top);
  const r = convert(file, { out: path.join(top, 'out') });
  const text = reportText(file, r);
  assert.strictEqual(r.control.Package, 'some-one.ghost');
  assert.match(text, /install script understood/);
  assert.match(text, /unset hakchi setting cfg_other_mod/);
  assert.ok(fs.existsSync(path.join(r.dir, 'usr/lib/some-one.ghost/defaults/var/lib/clover/profiles/0/x.txt')), '$savepath followed (kept as a default)');
  assert.ok(!fs.existsSync(path.join(r.dir, 'var/lib/clover')), 'the package never owns files in the data folder');
  const seed = fs.readFileSync(path.join(r.dir, 'CONTROL/postinst'), 'utf8');
  assert.match(seed, /\[ -e '\/var\/lib\/clover\/profiles\/0\/x\.txt' \] \|\| \{ mkdir -p/);
  execSync(`sh -n ${path.join(r.dir, 'CONTROL/postinst')}`);
  assert.deepStrictEqual(r.fixes.map((f) => f.applied), [false, false, false, false]);
  assert.match(r.fixes[0].text, /p9999_ghost_debug looks like a debugging script/);
  assert.match(r.fixes[1].text, /SNES menu has \.\.\.\/resources\/layout\/asset\/sprite\/, not \.\.\.\/resources\/layout\/asset\/sprites\//);
  assert.match(r.fixes[2].text, /\/usr\/share\/ui\/\$regiondir.*only the menu's folder on snes-eur, snes-usa.*snes-jpn \(Super Famicom\) has its menu in \/usr\/share\/ui\/shvc/);
  assert.match(r.fixes[3].text, /Keep them in \/usr\/share\/themes\/snes\/some-one.ghost/);
  assert.strictEqual(r.control.Console, 'snes-eur, snes-usa');
  assert.match(text, /To make fixes, convert again with --fix 1,2,3,4/);
  const hook0 = fs.readFileSync(path.join(r.dir, 'etc/console/boot.d/50-some-one.ghost-ghost'), 'utf8');
  assert.ok(hook0.includes('/usr/share/ui/$regiondir/') && !hook0.includes('console/paths'), 'nothing changed without --fix');

  const f = convert(file, { out: path.join(top, 'out'), fix: 'all' });
  assert.ok(f.fixes.every((x) => x.applied));
  assert.strictEqual(f.control.Console, 'snes');
  assert.strictEqual(f.control.Depends, `console-base (>= ${require('../src/base').BASE_VERSION})`);
  const hooks = fs.readdirSync(path.join(f.dir, 'etc/console/boot.d'));
  assert.deepStrictEqual(hooks, ['50-some-one.ghost'], 'debug script left out');
  const hook = fs.readFileSync(path.join(f.dir, 'etc/console/boot.d', hooks[0]), 'utf8');
  assert.match(hook, /\. \/usr\/lib\/console\/paths\n\[ -n "\$CONSOLE_UI" \] \|\| exit 0\n/);
  assert.match(hook, /for m in \/etc\/preinit\.d\/b8024_themeselector \/etc\/console\/theme-manager; do\n  \[ -e "\$m" \] && exit 0\ndone/, 'does nothing when Theme Selector applies themes');
  assert.strictEqual(f.control.Covers, '$CONSOLE_UI/resources/layout/asset/sprite/wallpaper/wall.png, $CONSOLE_UI/resources/sprites/packed.png');
  assert.ok(!hook.includes('softwareCheck') && !hook.includes('regiondir'), 'lines for the old folder dropped');
  assert.ok(hook.includes('overmount "/usr/share/themes/snes/some-one.ghost/resources/layout/asset/sprite/wallpaper/wall.png" "$CONSOLE_UI/resources/layout/asset/sprite/wallpaper/wall.png"'), hook);
  assert.ok(fs.existsSync(path.join(f.dir, 'usr/share/themes/snes/some-one.ghost/resources/layout/asset/sprite/wallpaper/wall.png')));
  assert.ok(!fs.existsSync(path.join(f.dir, 'usr/share/clover-ui')));
  // Only some fixes.
  const g = convert(file, { out: path.join(top, 'out'), fix: '3' });
  assert.deepStrictEqual(g.fixes.map((x) => x.applied), [false, false, true, false]);
  assert.strictEqual(g.control.Console, 'snes');
  const pkg = P.readCpkg(P.buildFolder(f.dir)[0].cpkg);
  assert.deepStrictEqual(P.checkPackage(pkg).filter((i) => i.level === 'error'), []);
});

test('convert offers to rename a file that a bind mount names slightly differently', () => {
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv4-'));
  const file = path.join(top, 'gb.hmod');
  fs.writeFileSync(file, gzip(tar([
    { path: 'readme.md', data: '---\nName: GB\nCreator: X\nCategory: Themes\nVersion: 1\n---\nGB.\n' },
    { path: 'usr/share/clover-ui/resources/layout/asset/sprites/wallpaper/wall.png', data: 'PNG' },
    { path: 'etc/preinit.d/p7777_gb', data: 'overmount "/usr/share/clover-ui/resources/layout/asset/sprite/wallpaper/wall.png" "/usr/share/ui/snes-usa/resources/layout/asset/sprite/wallpaper/wall.png"\n' },
  ])));
  const r = convert(file, { out: path.join(top, 'out'), id: 'x.gb', fix: '1' });
  assert.match(r.fixes[0].text, /bind-mounts \/usr\/share\/clover-ui\/resources\/layout\/asset\/sprite\/wallpaper\/wall.png, but the package has the file as .*sprites/);
  assert.ok(fs.existsSync(path.join(r.dir, 'usr/share/clover-ui/resources/layout/asset/sprite/wallpaper/wall.png')));
  assert.match(r.fixes[1].text, /\/usr\/share\/ui\/snes-usa; that's only the menu's folder on snes-usa/);
  assert.strictEqual(r.control.Console, 'snes-usa');
});

test('convert knows /etc/clover/ui names the SNES menu folder', () => {
  const { convert, scriptUiRefs } = require('../src/convert');
  const refs = scriptUiRefs('p7777_x', 'local regiondir="$(cat "$rootfs/etc/clover/ui")"\novermount "/usr/share/clover-ui/resources/sprites/packed.png" "/usr/share/ui/$regiondir/resources/sprites/packed.png"\n');
  assert.deepStrictEqual(refs.map((r) => [r.kind, r.role]), [['clover-ui', 'source'], ['etc-clover-ui', 'target']]);
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv5-'));
  const file = path.join(top, 'x.hmod');
  fs.writeFileSync(file, gzip(tar([
    { path: 'usr/share/clover-ui/resources/sprites/packed.png', data: 'PNG' },
    { path: 'etc/preinit.d/p7777_x', data: 'local regiondir="$(cat "$rootfs/etc/clover/ui")"\novermount "/usr/share/clover-ui/resources/sprites/packed.png" "/usr/share/ui/$regiondir/resources/sprites/packed.png"\n' },
  ])));
  const r = convert(file, { out: path.join(top, 'out'), id: 'x.y' });
  assert.strictEqual(r.control.Console, 'snes');
  assert.strictEqual(r.fixes.length, 1, 'only the storage fix');
});

test('menu paths are checked per console where a console has its own scan', () => {
  const PATHS = require('../src/paths');
  assert.strictEqual(PATHS.checkUiPathFor('snes-usa', 'resources/fonts/l.font').status, 'known');
  assert.deepStrictEqual(PATHS.checkUiPathFor('snes-jpn', 'resources/fonts/l.font').fix, 'resources/fonts/l.fnt');
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv6-'));
  const file = path.join(top, 'font.hmod');
  fs.writeFileSync(file, gzip(tar([
    { path: 'usr/share/font-theme/l.font', data: 'F' },
    { path: 'etc/preinit.d/p7000_font', data: 'local ui="$(cat /etc/clover/ui)"\noverlay=x\nmount_bind "/usr/share/font-theme/l.font" "/usr/share/ui/$ui/resources/fonts/l.font"\n' },
  ])));
  const r = convert(file, { out: path.join(top, 'out'), id: 'x.font' });
  assert.strictEqual(r.control.Console, 'snes-eur, snes-usa');
  assert.match(r.report.map((x) => x.text).join('\n'), /snes-jpn \(Super Famicom\) has no resources\/fonts\/l\.font \(it has resources\/fonts\/l\.fnt\)/);
});

test('a hmod without a readme or author gets one, blank where unknown, in the unknown namespace', () => {
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv7-'));
  const file = path.join(top, 'Cool_Mod.hmod');
  fs.writeFileSync(file, gzip(tar([{ path: 'usr/bin/cool', data: '#!/bin/sh\necho cool\n', mode: 0o755 }])));
  const r = convert(file, { out: path.join(top, 'out') });
  assert.strictEqual(r.control.Package, 'unknown.cool-mod');
  assert.strictEqual(r.control.Version, '1.0.0');
  assert.deepStrictEqual(r.missing, ['name', 'creator', 'version', 'category', 'description', 'homepage', 'maintainer', 'license']);
  const readme = fs.readFileSync(path.join(r.dir, 'CONTROL/readme.md'), 'utf8');
  assert.strictEqual(readme, '---\nName:\nCreator:\nCategory:\nVersion: 1.0.0\nConsole:\nLicense:\nHomepage:\n---\n');
  const pkg = P.readCpkg(P.buildFolder(r.dir)[0].cpkg);
  assert.ok(pkg.controlFiles['readme.md']);
  assert.ok(P.checkPackage(pkg).some((i) => /unknown" namespace/.test(i.text)));
  // Answers (as typed at the prompts) fill the gaps.
  const g = convert(file, { out: path.join(top, 'out'), creator: 'Jane Doe', name: 'Cool Mod', license: 'MIT', description: 'Prints cool.' });
  assert.strictEqual(g.control.Package, 'jane-doe.cool-mod');
  assert.strictEqual(g.control.License, 'MIT');
  assert.deepStrictEqual(g.missing, ['version', 'category', 'homepage', 'maintainer']);
  assert.match(fs.readFileSync(path.join(g.dir, 'CONTROL/readme.md'), 'utf8'), /^---\nName: Cool Mod\nCreator: Jane Doe\nCategory:\nVersion: 1.0.0\nConsole:\nLicense: MIT\nHomepage:\n---\n\nPrints cool\.\n$/);
});

test('build adds a readme made from the control fields when a folder has none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-readme-'));
  fs.mkdirSync(path.join(dir, 'CONTROL'));
  fs.writeFileSync(path.join(dir, 'CONTROL/control'), 'Package: x.y\nVersion: 2.1\nArchitecture: all\nMaintainer: X <x@example.org>\nDescription: Y tool\n Does y.\nSection: tools\nDisplay-Name: Y\n');
  fs.mkdirSync(path.join(dir, 'usr/share/y'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'usr/share/y/a'), 'a');
  const [b] = P.buildFolder(dir);
  assert.ok(b.addedReadme);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'CONTROL/readme.md'), 'utf8'), '---\nName: Y\nCreator:\nCategory: tools\nVersion: 2.1\nConsole:\nLicense:\nHomepage:\n---\n\nDoes y.\n');
  assert.ok(!P.buildFolder(dir)[0].addedReadme, 'kept once it exists');
});

test('NES theme files: folder copies in install scripts, resources/ at the top, and bind mounts over the menu', () => {
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv8-'));
  const files = [
    { path: 'readme.md', data: '---\nName: VB\nCreator: X\nCategory: Themes\n---\nA theme.\n' },
    { path: 'resources/sprites/nes.png', data: 'P' },
    { path: 'resources/sounds/hvc/bgm_home.wav', data: 'W' },
    { path: 'resources/scripts/colors_nes.lua', data: 'L' },
    { path: 'resources/sprites/extra.png', data: 'E' },
  ];
  // An install script copying the folder (hakchi's copy is rsync: the folder goes inside).
  const a = path.join(top, 'a.hmod');
  fs.writeFileSync(a, gzip(tar([...files, { path: 'install', data: 'copy "$transferpath/resources" "$rootfs/usr/share/clover-ui/"\nreturn 1\n' }])));
  const r = convert(a, { out: path.join(top, 'out'), id: 'x.vb-a' });
  assert.match(r.report.map((x) => x.text).join('\n'), /install script understood: it copies resources\/ \(4 files\) → \/usr\/share\/clover-ui\/resources\//);
  assert.ok(fs.existsSync(path.join(r.dir, 'usr/share/clover-ui/resources/sprites/nes.png')));
  assert.match(r.fixes[0].text, /3 of them replace the NES menu's own files/);
  const ra = convert(a, { out: path.join(top, 'out'), id: 'x.vb-a', fix: 'all' });
  assert.ok(fs.existsSync(path.join(ra.dir, 'usr/share/themes/nes/x.vb-a/resources/sprites/nes.png')));
  assert.ok(fs.existsSync(path.join(ra.dir, 'usr/share/clover-ui/resources/sprites/extra.png')), 'a new file goes into the menu folder');
  assert.ok(!fs.existsSync(path.join(ra.dir, 'usr/share/clover-ui/resources/sprites/nes.png')));
  const hook = fs.readFileSync(path.join(ra.dir, 'etc/console/boot.d/50-x.vb-a-menu'), 'utf8');
  assert.match(hook, /store=\/usr\/share\/themes\/nes\/x\.vb-a\nfor f in \\\n  resources\/scripts\/colors_nes\.lua \\\n  resources\/sounds\/hvc\/bgm_home\.wav \\\n  resources\/sprites\/nes\.png; do\n/);
  assert.strictEqual(ra.control.Console, 'nes');
  assert.strictEqual(ra.control.Restart, 'console');
  assert.strictEqual(ra.control.Covers, '$CONSOLE_UI/resources/scripts/colors_nes.lua, $CONSOLE_UI/resources/sounds/hvc/bgm_home.wav, $CONSOLE_UI/resources/sprites/nes.png');
  assert.match(hook, /b8024_themeselector/);
  assert.match(ra.control.Depends, /console-base \(>= 0\.2\.0\)/);
  // No install script: the files sit at the top, so they'd land in /resources.
  const b = path.join(top, 'b.hmod');
  fs.writeFileSync(b, gzip(tar(files)));
  const n = convert(b, { out: path.join(top, 'out'), id: 'x.vb-b' });
  assert.match(n.fixes[0].text, /they'd be installed in \/resources\/.*3 of them replace the NES menu's own files/);
  assert.strictEqual(n.control.Restart, 'none');
  const f = convert(b, { out: path.join(top, 'out'), id: 'x.vb-b', fix: '1' });
  assert.ok(fs.existsSync(path.join(f.dir, 'usr/share/themes/nes/x.vb-b/resources/scripts/colors_nes.lua')));
  assert.ok(!fs.existsSync(path.join(f.dir, 'resources')));
  assert.strictEqual(f.control.Console, 'nes');
  assert.strictEqual(f.control.Restart, 'console');
});

test('remove suggests the closest installed name', () => {
  const inst = { 'console-base': {}, 'console-nes-usa': {}, 'unknown.virtual-boy-theme-nes-classic': {}, 'dna64.notes': {} };
  assert.strictEqual(C.notInstalled('unknown.virtualboy-theme', inst), 'unknown.virtualboy-theme is not installed. Did you mean unknown.virtual-boy-theme-nes-classic?');
  assert.strictEqual(C.notInstalled('dna64.note', inst), 'dna64.note is not installed. Did you mean dna64.notes?');
  assert.strictEqual(C.notInstalled('foo.bar', inst), 'foo.bar is not installed. Installed packages: dna64.notes, unknown.virtual-boy-theme-nes-classic');
});

test('batch findings: hex preinit names, transfer_default, folder loops, links on Windows, category, storage paths', () => {
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv9-'));
  const file = path.join(top, 'ra.hmod');
  fs.writeFileSync(file, gzip(tar([
    { path: 'readme.md', data: '---\nName: RA\nCreator: X\nCategory: User Interface Mods\n---\nRA.\n' },
    { path: 'etc/preinit.d/pe9af_retroarch', data: 'echo ra\n' },
    { path: 'bin/ra', data: '#!/bin/sh\necho\n', mode: 0o755 },
    { path: 'usr/lib/libx.so.1.2', data: 'L' },
    { path: 'usr/lib/libx.so.1', type: 'symlink', link: 'libx.so.1.2' },
    { path: 'usr/share/themes/snes/usa/resources/sprites/packed.png', data: 'P' },
    { path: 'install', data: 'transfer_default\nchmod +x "$rootfs"/bin/*\nfor dir in system saves; do\n  mkdir -p "$rootfs/etc/libretro/$dir"\ndone\nreturn 1\n' },
  ])));
  // As on Windows without Developer Mode: no links can be made.
  const real = fs.symlinkSync;
  fs.symlinkSync = () => { const e = new Error('EPERM: operation not permitted, symlink'); e.code = 'EPERM'; throw e; };
  let r;
  try { r = convert(file, { out: path.join(top, 'out'), id: 'x.ra' }); } finally { fs.symlinkSync = real; }
  const text = r.report.map((x) => x.text).join('\n');
  assert.match(text, /etc\/preinit\.d\/pe9af_retroarch became the boot hook/);
  assert.match(text, /install script understood: it runs hakchi's default copy \(transfer_default\); makes 2 folder\(s\)/);
  assert.match(text, /Section ui \(Category: User Interface Mods\)/);
  assert.doesNotMatch(text, /themes\/snes\/usa.*bind-mount over this file/);
  assert.match(text, /1 link\(s\) kept in CONTROL\/symlinks/);
  assert.ok(fs.existsSync(path.join(r.dir, 'bin/ra')));
  assert.ok(fs.statSync(path.join(r.dir, 'etc/libretro/saves')).isDirectory());
  assert.strictEqual(fs.readFileSync(path.join(r.dir, 'CONTROL/symlinks'), 'utf8'), 'usr/lib/libx.so.1 -> libx.so.1.2\n');
  const pkg = P.readCpkg(P.buildFolder(r.dir)[0].cpkg);
  const link = pkg.data.find((e) => e.path.replace(/^\.\//, '') === 'usr/lib/libx.so.1');
  assert.ok(link && link.type === 'symlink' && link.link === 'libx.so.1.2', 'build turns it back into a link');
  assert.ok(pkg.data.some((e) => e.type === 'dir' && e.path.replace(/^\.\//, '').replace(/\/$/, '') === 'etc/libretro/saves'), 'empty folders are kept in the .cpkg');
  assert.ok(!pkg.data.some((e) => ['', '.', './'].includes(e.path)), 'no root entry');
});

test('install scripts that delete hmod files, and one-time disk tools', () => {
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv10-'));
  const a = path.join(top, 'bt.hmod');
  fs.writeFileSync(a, gzip(tar([
    { path: 'pack-hmod', data: '#!/bin/sh\n' },
    { path: 'usr/bin/unused/x', data: 'X' },
    { path: 'usr/bin/bt', data: 'B' },
    { path: 'install', data: 'rm "$transferpath/pack-hmod"\nrm -rf "$transferpath/usr/bin/unused/"\nsed -i x "$rootfs/etc/inetd.conf"\n' },
  ])));
  const r = convert(a, { out: path.join(top, 'out'), id: 'x.bt' });
  assert.match(r.report.map((x) => x.text).join('\n'), /left out pack-hmod, usr\/bin\/unused: the install script deletes them/);
  assert.ok(!fs.existsSync(path.join(r.dir, 'pack-hmod')) && !fs.existsSync(path.join(r.dir, 'usr/bin/unused')));
  assert.ok(fs.existsSync(path.join(r.dir, 'usr/bin/bt')));
  const b = path.join(top, 'sd.hmod');
  fs.writeFileSync(b, gzip(tar([{ path: 'sfdisk', data: 'E' }, { path: 'install', data: 'dd if=/dev/zero of=/dev/mmcblk0 bs=1 count=446\nreturn 1\n' }])));
  const d = convert(b, { out: path.join(top, 'out'), id: 'x.sd' });
  assert.match(d.report.filter((x) => x.level === 'error').map((x) => x.text).join('\n'), /write to a disk or flash device \(dd if=\/dev\/zero of=\/dev\/mmcblk0/);
});

test('keep-config helpers become conffiles; lines added to shared files become postinst/prerm', () => {
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv11-'));
  const w = path.join(top, 'wpa.hmod');
  fs.writeFileSync(w, gzip(tar([
    { path: 'bin/wpa_supplicant', data: 'W' },
    { path: 'etc/wpa_supplicant/wpa_supplicant.conf', data: 'network={}\n' },
    { path: 'install', data: '#!/bin/sh\n\nkeepconfig1(){\n  [ -f "$rootfs/$1" ] || copy "$1" "$rootfs/$1"\n  rm -f "$1"\n}\n\n#keepconfig1 "etc/network/interfaces.d/wlan0"\nkeepconfig1 "etc/wpa_supplicant/wpa_supplicant.conf"\n\nreturn 0\n' },
  ])));
  const r = convert(w, { out: path.join(top, 'out'), id: 'x.wpa' });
  assert.match(r.report.map((x) => x.text).join('\n'), /install script understood/);
  assert.strictEqual(fs.readFileSync(path.join(r.dir, 'CONTROL/conffiles'), 'utf8'), '/etc/wpa_supplicant/wpa_supplicant.conf\n');
  assert.ok(fs.existsSync(path.join(r.dir, 'etc/wpa_supplicant/wpa_supplicant.conf')));
  const b = path.join(top, 'bt.hmod');
  fs.writeFileSync(b, gzip(tar([
    { path: 'usr/bin/bluetoothctl', data: 'B' },
    { path: 'install', data: 'bluetoothctl_inet="787 stream tcp nowait root bluetoothctl bluetoothctl"\nsed "/^$bluetoothctl_inet\\$/d" -i "$rootfs/etc/inetd.conf"\necho "$bluetoothctl_inet" >> "$rootfs/etc/inetd.conf"\n' },
    { path: 'uninstall', data: 'bluetoothctl_inet="787 stream tcp nowait root bluetoothctl bluetoothctl"\nsed "/^$bluetoothctl_inet\\$/d" -i "$rootfs/etc/inetd.conf"\nrm -rf "$rootfs/var/lib/bluetooth/"\nrm -rf "/usr/var/lib/dbus/"\nrm -f "$rootfs/usr/share/clover-ui/x.png"\n' },
  ])));
  const t2 = convert(b, { out: path.join(top, 'out'), id: 'x.bt' });
  const text = t2.report.map((x) => x.text).join('\n');
  assert.match(text, /install script understood/);
  assert.match(text, /uninstall removed the hmod's files and the lines its install script added/);
  const post = fs.readFileSync(path.join(t2.dir, 'CONTROL/postinst'), 'utf8');
  assert.match(post, /grep -qxF '787 stream tcp nowait root bluetoothctl bluetoothctl' \/etc\/inetd\.conf 2>\/dev\/null \|\| echo '787 stream tcp nowait root bluetoothctl bluetoothctl' >> \/etc\/inetd\.conf/);
  assert.match(fs.readFileSync(path.join(t2.dir, 'CONTROL/prerm'), 'utf8'), /grep -vxF '787 stream/);
  const postrm = fs.readFileSync(path.join(t2.dir, 'CONTROL/postrm'), 'utf8');
  assert.match(postrm, /rm -rf '\/var\/lib\/bluetooth'\nrm -rf '\/usr\/var\/lib\/dbus'/);
  assert.doesNotMatch(postrm, /clover-ui/, 'never the menu\'s files');
  // The scripts work: add once, remove again.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-inetd-'));
  const inetd = path.join(dir, 'inetd.conf');
  fs.writeFileSync(inetd, '21 stream tcp nowait root ftpd ftpd\n');
  const run = (f) => {
    const sc = path.join(dir, f);
    fs.writeFileSync(sc, fs.readFileSync(path.join(t2.dir, 'CONTROL', f), 'utf8').split('/etc/inetd.conf').join(inetd));
    execSync(`sh ${sc}`);
  };
  run('postinst'); run('postinst');
  assert.strictEqual(fs.readFileSync(inetd, 'utf8'), '21 stream tcp nowait root ftpd ftpd\n787 stream tcp nowait root bluetoothctl bluetoothctl\n');
  run('prerm');
  assert.strictEqual(fs.readFileSync(inetd, 'utf8'), '21 stream tcp nowait root ftpd ftpd\n');
});

test("Options Menu's install script: settings kept, old hmods refused, executables, legacy files", () => {
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv12-'));
  const file = path.join(top, 'options_menu.hmod');
  fs.writeFileSync(file, gzip(tar([
    { path: 'readme.md', data: '---\nName: Options Menu\nCreator: CompCom\nCategory: Options Menu\nVersion: 2.1.1\n---\nMenu.\n' },
    { path: 'etc/options_menu/options', data: 'ELF', mode: 0o644 },
    { path: 'etc/options_menu/optiond', data: 'ELF', mode: 0o644 },
    { path: 'etc/options_menu/ui_style.cfg', data: 'x' },
    { path: 'bin/standby', data: 'S', mode: 0o644 },
    { path: 'install', data: fs.readFileSync(path.join(__dirname, 'fixtures/options-menu-install.sh')) },
    { path: 'uninstall', data: 'rm -f "$rootfs/etc/options_menu/button.cfg"\nrm -f "$rootfs/etc/options_menu/language.cfg"\nrm -f "$rootfs/usr/share/clover-ui/x"\n' },
  ])));
  const r = convert(file, { out: path.join(top, 'out') });
  const text = r.report.map((x) => x.text).join('\n');
  assert.match(text, /install script understood: .*runs hakchi's default copy.*makes 7 file\(s\) executable; keeps \/etc\/options_menu\/button\.cfg, \/etc\/options_menu\/language\.cfg, \/etc\/options_menu\/ingame_blocked, \/etc\/options_menu\/controller\/home_combination\.prev across reinstalls; uninstalls older hmods \(options_deluxe\*, options_menu, options_menu_\*, hibernate_mod\*, om-wifi-backup\*, Hakchi_Options_Loadscreen_toggle\)/);
  assert.match(text, /they aren't in the package, and opkg never touches files it doesn't own/);
  assert.ok(fs.statSync(path.join(r.dir, 'etc/options_menu/options')).mode & 0o111, 'made executable');
  const pre = fs.readFileSync(path.join(r.dir, 'CONTROL/preinst'), 'utf8');
  assert.match(pre, /\/var\/lib\/hakchi\/hmod\/uninstall-options_deluxe\* \/var\/lib\/hakchi\/hmod\/uninstall-options_menu /);
  assert.match(pre, /"\/etc\/init\.d\/S83standby_watchdog"/);
  assert.match(pre, /"\/etc\/options_menu\/language\/commands\/c0090_Japanese"/);
  execSync(`sh -n ${path.join(r.dir, 'CONTROL/preinst')}`);
  const postrm = fs.readFileSync(path.join(r.dir, 'CONTROL/postrm'), 'utf8');
  assert.match(postrm, /rm -rf '\/etc\/options_menu\/button\.cfg'\nrm -rf '\/etc\/options_menu\/language\.cfg'/);
  assert.doesNotMatch(postrm, /clover-ui/);
  assert.strictEqual(r.control.Provides, 'options-menu');
  assert.ok(!/options-menu/.test(r.control.Depends || ''), 'the menu itself does not depend on itself');
  assert.match(fs.readFileSync(path.join(r.dir, 'CONTROL/modes'), 'utf8'), /^etc\/options_menu\/options$/m);
  // An add-on depends on it.
  const addonFile = path.join(top, 'om-addon.hmod');
  fs.writeFileSync(addonFile, gzip(tar([
    { path: 'readme.md', data: '---\nName: Addon\nCreator: DefKorns\nCategory: Options Menu - Addons\nVersion: 1.0.0\n---\nAdd-on.\n' },
    { path: 'etc/options_menu/addon/run', data: '#!/bin/sh\n', mode: 0o755 },
  ])));
  const a = convert(addonFile, { out: path.join(top, 'out') });
  assert.match(a.control.Depends, /(^|, )options-menu$/);
});

test('list --built and clean work on the packages folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-built-'));
  const a = P.makeCpkg({ Package: 'x.one', Version: '1.2', Architecture: 'all', Maintainer: 'X <x@example.org>', Description: 'one', Console: 'nes', 'Display-Name': 'One' }, {}, [{ path: 'usr/share/x/a', data: 'a', mode: 0o644 }]);
  fs.writeFileSync(path.join(dir, a.fileName), a.cpkg);
  fs.mkdirSync(path.join(dir, 'x.one', 'CONTROL'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'x.one', 'CONTROL', 'control'), 'Package: x.one\n');
  fs.writeFileSync(path.join(dir, 'x.one.conversion.txt'), 'r');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep');
  const lines = [];
  const rows = await C.listBuilt(dir, null, (l) => lines.push(l));
  assert.deepStrictEqual(rows, [['x.one', '1.2', 'nes', 'One']]);
  const fake = { installed: async () => ({ 'x.one': { Version: '1.0' } }) };
  assert.deepStrictEqual(await C.listBuilt(dir, fake, () => {}), [['x.one', '1.2', 'nes', 'older installed (1.0)', 'One']]);
  assert.deepStrictEqual(C.builtFiles(dir, ['x.one']).map((f) => path.basename(f.path)).sort(), ['x.one', 'x.one.conversion.txt', 'x.one_1.2_all.cpkg']);
  assert.deepStrictEqual(C.builtFiles(dir, ['x.two']), []);
  assert.ok(!C.builtFiles(dir, null).some((f) => f.path.endsWith('notes.txt')), 'other files are left alone');
});

test('versions in opkg order, indexes, and picking a source', async () => {
  const R = require('../src/repo');
  const lt = (a, b) => assert.strictEqual(R.compareVersions(a, b), -1, `${a} < ${b}`);
  lt('1.0.1~local', '1.0.1'); lt('1.0.9', '1.0.10'); lt('2.1.1', '2.1.1-r1'); lt('2.1.1-r1', '2.1.1-r2');
  lt('1.0~beta', '1.0'); lt('1.0', '1.0.0'); lt('9.9', '1:0.1'); lt('1.0', '1.0a');
  assert.strictEqual(R.compareVersions('1.2.0', '1.2.0'), 0);

  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-repo-'));
  const mk = (dir, name, version) => {
    fs.mkdirSync(dir, { recursive: true });
    const b = P.makeCpkg({ Package: name, Version: version, Architecture: 'all', Maintainer: 'X <x@example.org>', Description: name, Console: 'all' }, {}, [{ path: `usr/share/${name}/a`, data: version, mode: 0o644 }]);
    fs.writeFileSync(path.join(dir, b.fileName), b.cpkg);
  };
  const local = path.join(top, 'packages');
  const mhr = path.join(top, 'mhr');
  mk(local, 'x.theme', '1.0.0~local'); mk(local, 'x.mine', '1.0');
  mk(mhr, 'x.theme', '1.0.0'); mk(mhr, 'x.theme', '1.1.0'); mk(mhr, 'x.lib', '2.0');
  // index: written, read back, and stale when the folder changes
  const entries = R.writeIndex(mhr, { commit: 'abc1234' });
  assert.strictEqual(entries.length, 3);
  const text = fs.readFileSync(path.join(mhr, 'Packages'), 'utf8');
  const block = text.split('\n\n').find((b) => /Version: 1\.1\.0/.test(b));
  for (const re of [/^Package: x\.theme$/m, /^Filename: x\.theme_1\.1\.0_all\.cpkg$/m, /^Size: \d+$/m, /^MD5Sum: [0-9a-f]{32}$/m, /^SHA256sum: [0-9a-f]{64}$/m, /^Source-Commit: abc1234$/m]) assert.match(block, re);
  const sources = [{ name: 'local', dir: local, local: true }, { name: 'mhr', dir: mhr, local: false }];
  assert.strictEqual(R.readSource(sources[1]).note, null);
  assert.match(R.readSource(sources[0]).note || '', /^$/, 'no index: read from the files, no complaint');
  mk(mhr, 'x.new', '1');
  assert.match(R.readSource(sources[1]).note, /out of date/);
  fs.rmSync(path.join(mhr, 'x.new_1_all.cpkg'));
  const cat = R.catalog(sources);
  const none = { installed: {}, origins: {} };
  assert.match(R.pick('x.theme', cat, sources, none).error, /more than one source \(local, mhr\)/);
  assert.strictEqual(R.pick('x.theme', cat, sources, { ...none, from: 'mhr' }).pkg.version, '1.1.0');
  assert.strictEqual(R.pick('x.lib', cat, sources, none).pkg.source, 'mhr');
  // pinned: installed from local, never replaced from mhr
  const fromLocal = { installed: { 'x.theme': { Version: '1.0.0~local' } }, origins: { 'x.theme': 'local' } };
  assert.strictEqual(R.pick('x.theme', cat, sources, fromLocal).pkg.source, 'local');
  assert.match(R.pick('x.theme', cat, sources, { ...fromLocal, from: 'mhr' }).error, /local build, which no source replaces\. Remove it first/);
  // installed from mhr: stays with mhr; upgrade-all finds 1.1.0 there
  const fromMhr = { installed: { 'x.theme': { Version: '1.0.0' } }, origins: { 'x.theme': 'mhr' } };
  assert.strictEqual(R.pick('x.theme', cat, sources, fromMhr).pkg.version, '1.1.0');
  const up = await R.planInstall({ upgradeAll: true, args: [], sources, ...fromMhr });
  assert.deepStrictEqual(up.files.map((f) => path.basename(f)), ['x.theme_1.1.0_all.cpkg']);
  assert.strictEqual(up.srcMap.get(path.resolve(up.files[0])), 'mhr');
  assert.ok(!up.pool.some((f) => /x\.theme/.test(f)), 'installed packages never come in as dependencies');
  const same = await R.planInstall({ upgradeAll: true, args: [], sources, installed: { 'x.theme': { Version: '1.1.0' } }, origins: { 'x.theme': 'mhr' } });
  assert.strictEqual(same.nothing, 'Everything is up to date.');
  // a file named directly from the local folder is a local build
  const direct = await R.planInstall({ args: [path.join(local, 'x.mine_1.0_all.cpkg')], sources, installed: {}, origins: {} });
  assert.strictEqual(direct.srcMap.get(path.resolve(direct.files[0])), 'local');
  // local builds of a package a source has get ~local
  assert.deepStrictEqual([...R.remoteNames(sources)].sort(), ['x.lib', 'x.theme']);
  const folder = path.join(top, 'build-theme');
  fs.mkdirSync(path.join(folder, 'CONTROL'), { recursive: true });
  fs.mkdirSync(path.join(folder, 'usr/share/x.theme'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'CONTROL/control'), 'Package: x.theme\nVersion: 1.2.0\nArchitecture: all\nMaintainer: X <x@example.org>\nDescription: t\n');
  fs.writeFileSync(path.join(folder, 'usr/share/x.theme/a'), 'a');
  const [b] = P.buildFolder(folder, { localNames: R.remoteNames(sources) });
  assert.strictEqual(b.control.Version, '1.2.0~local');
  assert.strictEqual(b.fileName, 'x.theme_1.2.0~local_all.cpkg');
});

test('b-scripts stay in /etc/preinit.d (hakchi loads them as functions); p-scripts become boot hooks', () => {
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-conv13-'));
  const file = path.join(top, 'ts.hmod');
  fs.writeFileSync(file, gzip(tar([
    { path: 'etc/preinit.d/b8024_themeselector', data: 'themeSelector(){\n  echo apply\n}\n' },
    { path: 'etc/preinit.d/p8024_themeselector', data: 'themeSelector\n' },
  ])));
  const r = convert(file, { out: path.join(top, 'out'), id: 'x.ts' });
  assert.ok(fs.existsSync(path.join(r.dir, 'etc/preinit.d/b8024_themeselector')));
  assert.deepStrictEqual(fs.readdirSync(path.join(r.dir, 'etc/console/boot.d')), ['50-x.ts']);
  assert.match(fs.readFileSync(path.join(r.dir, 'etc/console/boot.d/50-x.ts'), 'utf8'), /script_init\n[\s\S]*themeSelector/);
  assert.match(r.report.map((x) => x.text).join('\n'), /b8024_themeselector stays in \/etc\/preinit\.d/);
});

test('execute bits survive a folder without them (Windows)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modes-'));
  const put = (p, d) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), d, { mode: 0o644 }); };
  put('CONTROL/control', control({ ...BASE, Package: 'test.modes', Version: '1.0.0', Description: 'm', Section: 'tools', Console: 'all' }));
  put('CONTROL/modes', 'etc/app/listed\n');
  put('etc/app/listed', 'plain data');
  put('etc/app/daemon', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0]));
  put('etc/app/run.sh', '#!/bin/sh\necho hi\n');
  put('etc/app/data.cfg', 'x=1\n');
  for (const f of ['etc/app/listed', 'etc/app/daemon', 'etc/app/run.sh', 'etc/app/data.cfg']) fs.chmodSync(path.join(dir, f), 0o644);
  const built = P.buildFolder(dir);
  const read = P.readCpkg(built[0].cpkg);
  assert.ok(!read.controlFiles.modes, 'CONTROL/modes stays out of the package');
  const files = read.data;
  const mode = (p) => files.find((e) => e.path.replace(/^\.\//, '') === p).mode & 0o777;
  assert.strictEqual(mode('etc/app/listed'), 0o755);
  assert.strictEqual(mode('etc/app/daemon'), 0o755);
  assert.strictEqual(mode('etc/app/run.sh'), 0o755);
  assert.strictEqual(mode('etc/app/data.cfg'), 0o644);
});

test('online sources: index fetched, only needed packages downloaded, checksums enforced', async () => {
  const http = require('http');
  const R = require('../src/repo');
  const web = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-web-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-home-'));
  const mk = (ctl) => {
    const b = P.makeCpkg({ Version: '1.0', Architecture: 'all', Maintainer: 'T <t@example.org>', Description: 'x', Console: 'all', ...ctl }, {}, [{ path: `usr/share/${ctl.Package}/f`, data: ctl.Package, mode: 0o644 }]);
    fs.writeFileSync(path.join(web, b.fileName), b.cpkg); return b;
  };
  mk({ Package: 'web.app', Depends: 'web-lib' });
  mk({ Package: 'web.lib', Provides: 'web-lib' });
  mk({ Package: 'web.other' });
  R.writeIndex(web);
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/redirect/web.lib_1.0_all.cpkg') { res.writeHead(302, { Location: '/repo/web.lib_1.0_all.cpkg' }); res.end(); return; }
    const f = path.join(web, decodeURIComponent(req.url.replace(/^\/repo\//, '')));
    if (!req.url.startsWith('/repo/') || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200); res.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/repo/`;
  try {
    // One entry points elsewhere (a redirect, as GitHub release assets do).
    const idx = fs.readFileSync(path.join(web, 'Packages'), 'utf8').replace('Filename: web.lib_1.0_all.cpkg', `Filename: http://127.0.0.1:${server.address().port}/redirect/web.lib_1.0_all.cpkg`);
    fs.writeFileSync(path.join(web, 'Packages.gz'), require('zlib').gzipSync(idx));
    R.saveSources(home, [{ name: 'web', url: base, online: true }]);
    const sources = R.loadSources(home);
    assert.strictEqual(sources[1].online, true);
    assert.strictEqual(R.readSource(sources[1]).packages.length, 0, 'nothing before the first fetch');
    await R.refreshSources(sources);
    const pkgs = R.readSource(sources[1]).packages;
    assert.deepStrictEqual(pkgs.map((p) => p.name).sort(), ['web.app', 'web.lib', 'web.other']);
    assert.ok(!hits.some((h) => /\.cpkg$/.test(h)), 'no package downloaded just to list them');
    const plan = await R.planInstall({ args: ['web.app'], sources, installed: {}, origins: {} });
    assert.deepStrictEqual(plan.downloads.map((p) => p.name).sort(), ['web.app', 'web.lib'], 'only what web.app needs');
    await R.fetchPackages(plan.downloads);
    for (const f of [...plan.files, ...plan.pool]) assert.ok(fs.existsSync(f), `${f} downloaded`);
    assert.strictEqual(plan.srcMap.get(path.resolve(plan.files[0])), 'web');
    assert.ok(hits.includes('/redirect/web.lib_1.0_all.cpkg') && hits.includes('/repo/web.lib_1.0_all.cpkg'), 'redirect followed');
    // A changed file is refused, and a good cached copy is reused without downloading.
    const before = hits.length;
    await R.fetchPackages(plan.downloads);
    assert.strictEqual(hits.length, before, 'checked copies reused');
    const other = R.readSource(sources[1]).packages.find((p) => p.name === 'web.other');
    fs.appendFileSync(path.join(web, path.basename(other.file)), 'tampered');
    await assert.rejects(R.fetchPackages([other]), /web\.other 1\.0 from web: the download is \d+ bytes, the index says \d+/);
    assert.ok(!fs.existsSync(other.file), 'nothing kept from a bad download');
    // Unreachable: the cached index is used, with a note.
    server.close();
    const notes = [];
    const again = R.loadSources(home);
    await R.refreshSources(again, (m) => notes.push(m));
    assert.match(notes.join('\n'), /note: web: /);
    assert.match(R.readSource(again[1]).note, /couldn't reach it; using the copy of its index/);
    assert.strictEqual(R.readSource(again[1]).packages.length, 3);
    // Plain http only on this PC.
    await assert.rejects(R.fetchUrl('http://example.org/Packages.gz'), /only https:\/\/ addresses are allowed/);
    // Releases: entries point at <url>/<Package>_<Version>/<file>.
    const rel = R.indexEntries(web, { releaseBase: 'https://github.com/DNA64/test/releases/download/' });
    assert.ok(rel.some((e) => e.Filename === 'https://github.com/DNA64/test/releases/download/web.app_1.0/web.app_1.0_all.cpkg'));
    assert.strictEqual(R.entryUrl('https://dna64.github.io/repo/cpkg', 'a_1_all.cpkg'), 'https://dna64.github.io/repo/cpkg/a_1_all.cpkg');
  } finally {
    server.close();
  }
});

test('portable: settings stay in the tool folder, move with it and survive an update', () => {
  const S = require('../src/settings');
  assert.strictEqual(S.profileDir({ XDG_CONFIG_HOME: '/x' }, 'linux', '/h'), path.join('/x', 'cpkg-installer'));
  assert.strictEqual(S.profileDir({ APPDATA: '/roaming' }, 'win32', '/h'), path.join('/roaming', 'cpkg-installer'));
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'cpkgi-set-'));
  const dist = path.join(__dirname, '..', 'dist', 'cpkg-installer.cjs');
  const { spawnSync } = require('child_process');
  const profile = path.join(top, 'profile', 'cpkg-installer');
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(top, 'profile'), APPDATA: path.join(top, 'profile'), HOME: path.join(top, 'home') };
  const make = (v, portable = true) => {
    fs.mkdirSync(path.join(top, v, 'dist'), { recursive: true }); fs.copyFileSync(dist, path.join(top, v, 'dist', 't.cjs'));
    if (portable) fs.mkdirSync(path.join(top, v, 'data'));
  };
  const run = (v, ...a) => { const r = spawnSync(process.execPath, [path.join(top, v, 'dist', 't.cjs'), ...a], { env, encoding: 'utf8', cwd: top }); return r.stdout + r.stderr; };
  if (process.platform === 'darwin') return;
  // Fresh: nothing written outside the tool's folder.
  make('a');
  fs.mkdirSync(path.join(top, 'a/myrepo')); fs.mkdirSync(path.join(top, 'elsewhere'));
  run('a', 'source', 'add', 'inside', path.join('a', 'myrepo'));
  run('a', 'source', 'add', 'outside', 'elsewhere');
  assert.ok(!fs.existsSync(path.join(top, 'profile')), 'the profile is left alone');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(top, 'a/data/sources.json'))), [{ name: 'inside', dir: '../myrepo' }, { name: 'outside', dir: path.join(top, 'elsewhere') }]);
  // Moved: the source inside comes along.
  fs.renameSync(path.join(top, 'a'), path.join(top, 'b'));
  assert.ok(run('b', 'sources').includes(path.join(top, 'b', 'myrepo')));
  // 0.37.0 kept them in the profile: moved in once, and the profile folder is gone.
  make('c'); fs.mkdirSync(path.join(profile, 'cache/x'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'sources.json'), JSON.stringify([{ name: 'hub', dir: '/r' }]));
  assert.match(run('c', 'sources'), /moved here from .*profile/);
  assert.ok(!fs.existsSync(profile));
  assert.match(run('c', 'sources'), /^hub /m);
  // Before 0.37.0: next to the tool, with a relative folder.
  make('d'); fs.writeFileSync(path.join(top, 'd/sources.json'), JSON.stringify([{ name: 'mine', dir: 'repo' }]));
  assert.ok(run('d', 'sources').includes(path.join(top, 'd', 'repo')));
  // Without data/, the profile is used.
  make('e', false); run('e', 'source', 'add', 'x', 'elsewhere');
  assert.ok(fs.existsSync(path.join(profile, 'sources.json')) && !fs.existsSync(path.join(top, 'e/data')));
  // An unknown --from is reported before looking for a console.
  assert.match(run('c', 'install', 'a.b', '--from', 'modhub'), /There's no source called modhub\. Your sources: local, hub\.\nTo add it: cpkg-installer source add modhub https:\/\/dna64\.github\.io\/ModHubRepo\/cpkg\//);
});
