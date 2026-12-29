'use strict';
// Builds .cpkg packages and a local opkg feed (Packages + Packages.gz).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { tar, gzip, ar } = require('./archive');

// Order the control fields the way dpkg and opkg write them.
const FIELD_ORDER = [
  'Package', 'Version', 'Depends', 'Pre-Depends', 'Recommends', 'Suggests',
  'Provides', 'Conflicts', 'Breaks', 'Replaces', 'Section', 'Architecture',
  'Maintainer', 'Installed-Size', 'Description',
];

function controlText(fields) {
  const keys = Object.keys(fields).filter((k) => fields[k] !== undefined && fields[k] !== '');
  keys.sort((a, b) => {
    const ia = FIELD_ORDER.indexOf(a), ib = FIELD_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
  return keys
    .map((k) => {
      const v = String(fields[k]);
      // Continuation lines of a multi-line value start with a space.
      return `${k}: ${v.split('\n').map((l, i) => (i ? ` ${l || '.'}` : l)).join('\n')}`;
    })
    .join('\n') + '\n';
}

/**
 * pkg = {
 *   control: { Package, Version, Depends, ... },
 *   files:   { 'usr/bin/x': { data, mode } | string },
 *   scripts: { preinst, postinst, prerm, postrm },   // shell text
 *   conffiles: ['/etc/x.conf'],
 * }
 */
function buildCpkg(pkg) {
  const dataEntries = Object.entries(pkg.files || {}).map(([p, v]) =>
    typeof v === 'string' || Buffer.isBuffer(v)
      ? { path: p, data: v, mode: /(^|\/)s?bin\//.test(p) ? 0o755 : 0o644 }
      : v.link
        ? { path: p, link: v.link }
        : { path: p, data: v.data, mode: v.mode ?? 0o644 },
  );
  const installedSize = Math.ceil(
    dataEntries.reduce((n, e) => n + (e.link ? 0 : Buffer.byteLength(e.data)), 0) / 1024,
  );
  const control = {
    Architecture: 'all',
    Maintainer: 'cpkg-installer <noreply@example.invalid>',
    Section: 'test',
    ...pkg.control,
    'Installed-Size': String(installedSize),
  };
  const controlEntries = [{ path: 'control', data: controlText(control), mode: 0o644 }];
  for (const [name, body] of Object.entries(pkg.scripts || {})) {
    controlEntries.push({ path: name, data: body.startsWith('#!') ? body : `#!/bin/sh\n${body}`, mode: 0o755 });
  }
  if (pkg.conffiles?.length) {
    controlEntries.push({ path: 'conffiles', data: pkg.conffiles.join('\n') + '\n', mode: 0o644 });
  }
  const cpkg = ar([
    { name: 'debian-binary', data: '2.0\n' },
    { name: 'control.tar.gz', data: gzip(tar(controlEntries)) },
    { name: 'data.tar.gz', data: gzip(tar(dataEntries)) },
  ]);
  return { control, cpkg, fileName: `${control.Package}_${control.Version}_${control.Architecture}.cpkg` };
}

function hash(alg, buf) {
  return crypto.createHash(alg).update(buf).digest('hex');
}

/**
 * Build a feed from package definitions.
 * Returns { files: Map<name, Buffer> } holding every .cpkg plus Packages and Packages.gz.
 */
function buildFeed(pkgDefs) {
  const files = new Map();
  const stanzas = [];
  for (const def of pkgDefs) {
    const { control, cpkg, fileName } = buildCpkg(def);
    files.set(fileName, cpkg);
    stanzas.push(
      controlText({
        ...control,
        Filename: fileName,
        Size: String(cpkg.length),
        MD5Sum: hash('md5', cpkg),
        SHA256sum: hash('sha256', cpkg),
      }),
    );
  }
  const packages = Buffer.from(stanzas.join('\n'));
  files.set('Packages', packages);
  files.set('Packages.gz', gzip(packages));
  return { files };
}

function writeFeed(dir, feed) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, buf] of feed.files) fs.writeFileSync(path.join(dir, name), buf);
}

module.exports = { buildCpkg, buildFeed, writeFeed, controlText };
