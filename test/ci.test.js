'use strict';
// The central repository's .cpkg checks and publishing (src/ci.js). The ID and
// namespace rules are Mod Hub Studio's: STUDIO=<checkout of DNA64/ModHubStudio>.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const CI = require('../src/ci');
const P = require('../src/package');
const R = require('../src/repo');

const STUDIO = process.env.STUDIO || path.join(__dirname, '..', '..', 'mhr', 'studio');
const central = path.join(STUDIO, 'src', 'central.js');
const opts = { skip: fs.existsSync(central) ? false : 'needs a ModHubStudio checkout' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cpkg-ci-'));
const put = (root, files) => { for (const [f, d] of Object.entries(files)) { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, d); } };
const ctl = (id, version, extra = '') => `Package: ${id}\nVersion: ${version}\nArchitecture: all\nMaintainer: A <a@example.org>\nDescription: Test\nSection: tools\nLicense: MIT\nConsole: all\n${extra}`;
const alice = { login: 'alice', id: 101 };
const meta = (...m) => JSON.stringify({ maintainers: m });
const pkg = (id, version, { extra, files = {}, who = [alice] } = {}) => ({
  [`cpkg/${id}.json`]: meta(...who), [`cpkg/${id}/CONTROL/control`]: ctl(id, version, extra), [`cpkg/${id}/CONTROL/readme.md`]: '---\nName: T\n---\nT\n',
  [`cpkg/${id}/usr/share/${id}/f`]: `${version}\n`, ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`cpkg/${id}/${k}`, v])),
});
const config = { admins: ['DNA64'], maxPackageMB: 95 };

test('pull request rules', opts, async () => {
  const rules = await import(pathToFileURL(central).href);
  const run = (b, h, author = alice) => {
    const base = tmp(); const head = tmp(); put(base, b); put(head, h);
    return CI.checkCpkg({ rules, base, head, author, config });
  };
  const v1 = pkg('alice.tool', '1.0.0');
  let r = run({}, v1);
  assert.deepStrictEqual(r.errors, []);
  assert.match(r.approvals.join(), /new namespace "alice"/);
  assert.deepStrictEqual(run(v1, v1).changes, []);
  // Updates raise the version; revisions count; an unchanged version doesn't.
  assert.deepStrictEqual(run(v1, pkg('alice.tool', '1.0.0-r1')).errors, []);
  assert.deepStrictEqual(run(pkg('alice.tool', '1.9'), pkg('alice.tool', '1.10')).errors, []);
  assert.match(run(v1, pkg('alice.tool', '1.0.0', { files: { 'usr/share/x': 'x' } })).errors.join(), /already published at version 1\.0\.0.*1\.0\.0-r1/);
  assert.match(run(v1, pkg('alice.tool', '1.0.0~local')).errors.join(), /made on your PC/);
  // Ownership, by GitHub ID.
  assert.match(run(v1, pkg('alice.tool', '2.0'), { login: 'bob', id: 202 }).errors.join(), /belongs to alice/);
  assert.match(run(v1, pkg('alice.tool', '2.0'), { login: 'alice', id: 999 }).errors.join(), /belongs to alice/);
  assert.match(run(v1, {}, { login: 'bob', id: 202 }).errors.join(), /can't ask to remove/);
  assert.match(run(v1, {}).approvals.join(), /would be removed/);
  const bob = { login: 'bob', id: 202 };
  assert.match(run(v1, { ...v1, ...pkg('alice.other', '1.0', { who: [bob] }) }, bob).errors.join(), /namespace "alice" belongs to alice/);
  // The namespace of an .hmod package counts too.
  const hmod = { 'packages/alice.x.hmod': 'x', 'packages/alice.x.hmod.json': JSON.stringify({ version: '1', maintainers: [alice] }) };
  assert.match(run(hmod, { ...hmod, ...pkg('alice.other', '1.0', { who: [bob] }) }, bob).errors.join(), /belongs to alice/);
  assert.match(run({}, pkg('snes.thing', '1.0')).errors.join(), /reserved word/);
  // Nobody comes to own "unknown".
  const un = pkg('unknown.old-mod', '1.0');
  assert.match(run({}, un).approvals.join(), /no known author/);
  assert.deepStrictEqual(run(un, { ...un, ...pkg('unknown.two', '1.0', { who: [bob] }) }, bob).errors, []);
  assert.match(run(v1, { ...v1, 'cpkg/alice.tool.json': meta(alice, bob) }).approvals.join(), /Adds bob \(GitHub ID 202\)/);
  // Contents.
  const bad = (files, extra) => run({}, pkg('alice.tool', '1.0', { files, extra })).errors.join('\n');
  assert.match(bad({ 'tmp/x': 'x' }), /RAM disk/);
  assert.match(bad({ 'usr/share/ui/snes-usa/resources/sprites/packed.png': 'x' }), /snes-usa menu's own files/);
  assert.match(bad({ 'var/lib/clover/profiles/0/f': 'x' }), /data folder/);
  assert.match(bad({ 'var/lib/opkg/status': 'x' }), /opkg's package database/);
  assert.match(bad({}, 'Restart: sometimes\n'), /Restart/);
  assert.match(bad({ 'CONTROL/postrm': "#!/bin/sh\nrm -rf '/usr/share/clover-ui/resources/x'\n" }), /deletes files in the console's menu folder/);
  assert.match(run({}, { ...v1, 'cpkg/alice.tool/CONTROL/control': ctl('alice.other', '1.0') }).errors.join(), /says Package: alice\.other/);
  assert.match(run({}, { ...v1, 'cpkg/x.cpkg': 'x' }).errors.join(), /cpkg\/x\.cpkg doesn't belong/);
  assert.match(run({}, { 'cpkg/alice.tool/CONTROL/control': ctl('alice.tool', '1') }).errors.join(), /needs cpkg\/alice\.tool\.json/);
  assert.match(run({}, pkg('alice.tool', '1.0', { extra: 'Depends: bob.lib\n' })).warnings.join(), /depends on bob\.lib, which isn't in this repository/);
  assert.match(run({}, pkg('alice.tool', '1.0', { files: { 'CONTROL/postinst': '#!/bin/sh\n', 'etc/init.d/S50x': '#!/bin/sh\n' } })).notes.join(), /`CONTROL\/postinst`, `etc\/init\.d\/S50x`/);
  // Two packages that build the same name.
  assert.match(run({}, { ...pkg('alice.tool', '1.0', { extra: 'Data-Paths:\n /usr/share/alice.tool\n' }), ...pkg('alice.tool-content', '1.0') }).errors.join(), /would both make a package called alice\.tool-content/);
  // Links are refused, never followed.
  const base = tmp(); const head = tmp(); put(head, v1); fs.symlinkSync('/etc/passwd', path.join(head, 'cpkg/alice.tool/f'));
  r = CI.checkCpkg({ rules, base, head, author: alice, config });
  assert.match(r.errors.join(), /f is a link/);
  // split: cpkg/ gone from both; its namespace passed to the .hmod check.
  const b2 = tmp(); const h2 = tmp(); put(b2, v1); put(h2, pkg('alice.tool', '2.0'));
  assert.deepStrictEqual(CI.split({ rules, base: b2, head: h2 }), ['alice']);
  assert.ok(!fs.existsSync(path.join(b2, 'cpkg')) && !fs.existsSync(path.join(h2, 'cpkg')));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(b2, 'namespaces.json'))).namespaces, { alice: ['alice'] });
  assert.strictEqual(fs.readFileSync(path.join(h2, 'namespaces.json'), 'utf8'), fs.readFileSync(path.join(b2, 'namespaces.json'), 'utf8'));
});

test('publishing releases each version once', () => {
  const root = tmp(); const out = tmp(); const store = new Map();
  const releases = {
    assets: (t) => (store.has(t) ? [...store.get(t).keys()] : null), read: (t, n) => store.get(t).get(n),
    create: (t, { files }) => { assert.ok(!store.has(t)); store.set(t, new Map(files.map((f) => [f.name, Buffer.from(f.data)]))); },
  };
  const go = (commit) => CI.publish({ root, out, commit, releases, downloadBase: 'https://github.com/o/r/releases/download', config });
  const index = () => R.parseIndex(fs.readFileSync(path.join(out, 'cpkg/Packages'), 'utf8')).filter((c) => c.Package);
  assert.deepStrictEqual(go('c0'), { problems: [], released: [] }, 'an empty repository works');
  put(root, { ...pkg('alice.tool', '1.0', { extra: 'Data-Paths:\n /usr/share/alice.tool\n' }), ...pkg('alice.b', '1.0') });
  const stamp = JSON.stringify(CI.loadCpkg(root).packages.get('alice.tool').files.map((f) => f.path));
  assert.deepStrictEqual(go('c1').released, ['alice.b_1.0', 'alice.tool_1.0']);
  assert.strictEqual(JSON.stringify(CI.loadCpkg(root).packages.get('alice.tool').files.map((f) => f.path)), stamp, 'the checkout is left alone');
  assert.deepStrictEqual(index().map((c) => c.Package), ['alice.b', 'alice.tool', 'alice.tool-content']);
  assert.strictEqual(index()[2].Filename, 'https://github.com/o/r/releases/download/alice.tool_1.0/alice.tool-content_1.0_all.cpkg');
  // Again, later: nothing is rebuilt and the entries keep their commit.
  assert.deepStrictEqual(go('c2').released, []);
  assert.ok(index().every((c) => c['Source-Commit'] === 'c1'));
  // Changed without a new version: reported, and the released entry stays.
  put(root, { 'cpkg/alice.b/usr/share/x': 'x' });
  const r = go('c3');
  assert.match(r.problems.join(), /alice\.b: its files changed after 1\.0 was released/);
  assert.strictEqual(index().length, 3);
  // A broken package doesn't stop the others.
  put(root, pkg('alice.b', '1.1')); put(root, { 'cpkg/alice.tool/CONTROL/control': 'Package: alice.tool\n' });
  const s = go('c4');
  assert.deepStrictEqual(s.released, ['alice.b_1.1']);
  assert.match(s.problems.join(), /alice\.tool: /);
});

test('empty folders survive git (CONTROL/dirs)', () => {
  const d = tmp(); put(d, { 'CONTROL/control': ctl('alice.tool', '1.0'), 'CONTROL/dirs': 'etc/libretro/saves\n/usr/share/x/\n', 'usr/share/x/f': 'x' });
  const data = P.readCpkg(P.buildFolder(d)[0].cpkg).data;
  assert.ok(data.some((e) => e.type === 'dir' && /etc\/libretro\/saves\/?$/.test(e.path)));
});

test("a converted uninstall script never deletes outside the package's own folder", () => {
  const { convert } = require('../src/convert');
  const { tar, gzip } = require('../src/archive');
  const d = tmp();
  fs.writeFileSync(path.join(d, 'm.hmod'), gzip(tar([
    { path: 'readme.md', data: '---\nName: M\nCreator: A\nVersion: 1.0\n---\nx\n' },
    { path: 'usr/share/mymod/f', data: 'x' }, { path: 'etc/mymod/f', data: 'x' },
    { path: 'uninstall', data: '#!/bin/sh\nrm -f "$rootfs/usr/share/clover-ui/resources/sprites/nes.png"\nrm -f "$rootfs/usr/share/other/f"\nrm -f "$rootfs/usr/share/mymod/made"\nrm -f "$rootfs/etc/mymod/made.cfg"\n' },
  ])));
  const r = convert(path.join(d, 'm.hmod'), { out: path.join(d, 'out') });
  const post = fs.readFileSync(path.join(r.dir, 'CONTROL/postrm'), 'utf8');
  assert.deepStrictEqual(post.match(/^rm .*/gm), ["rm -rf '/usr/share/mymod/made'", "rm -rf '/etc/mymod/made.cfg'"]);
});
