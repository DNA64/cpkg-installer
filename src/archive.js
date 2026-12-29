'use strict';
// Minimal writers for the archive formats an .ipk is made of:
// ustar (tar), gzip (via Node's zlib) and the Unix "ar" container.

const zlib = require('zlib');

const MTIME = Math.floor(Date.UTC(2026, 0, 1) / 1000); // fixed, so builds are reproducible

function octal(n, width) {
  // width includes the trailing NUL
  return n.toString(8).padStart(width - 1, '0') + '\0';
}

function tarHeader({ name, mode, size, type, link = '' }) {
  const h = Buffer.alloc(512, 0);
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 154);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) {
      throw new Error(`Path too long for ustar: ${name}`);
    }
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  h.write(name, 0, 100, 'utf8');
  h.write(octal(mode, 8), 100, 'ascii');
  h.write(octal(0, 8), 108, 'ascii'); // uid root
  h.write(octal(0, 8), 116, 'ascii'); // gid root
  h.write(octal(size, 12), 124, 'ascii');
  h.write(octal(MTIME, 12), 136, 'ascii');
  h.write('        ', 148, 'ascii'); // checksum placeholder
  h.write(type, 156, 'ascii');
  if (link) h.write(link, 157, 100, 'utf8');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  h.write('root', 265, 'ascii');
  h.write('root', 297, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + ' ', 148, 'ascii');
  return h;
}

/**
 * Build an uncompressed tar.
 * entries: [{ path: 'usr/bin/x', data: Buffer|string, mode: 0o755 }]
 *          or [{ path: 'usr/share/x', link: '/target' }] for a symbolic link
 * Parent directories are added automatically. Paths are stored as "./path".
 */
function tar(entries) {
  const dirs = new Set();
  const files = [];
  for (const e of entries) {
    const clean = e.path.replace(/^\.?\/+/, '');
    const parts = clean.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    if (e.dir) { dirs.add(clean.replace(/\/+$/, '')); continue; }
    if (e.link) files.push({ path: clean, link: e.link });
    else files.push({ path: clean, data: Buffer.from(e.data), mode: e.mode ?? 0o644 });
  }
  // No "./" entry for the archive's root: opkg records it in the package's file
  // list as the destination itself ("" when that's "/"), and an upgrade then
  // fails to work out obsolete files ("unlinking  failed").
  const out = [];
  for (const d of [...dirs].sort()) {
    out.push(tarHeader({ name: `./${d}/`, mode: 0o755, size: 0, type: '5' }));
  }
  for (const f of files.sort((a, b) => a.path.localeCompare(b.path))) {
    if (f.link) {
      out.push(tarHeader({ name: `./${f.path}`, mode: 0o777, size: 0, type: '2', link: f.link }));
      continue;
    }
    out.push(tarHeader({ name: `./${f.path}`, mode: f.mode, size: f.data.length, type: '0' }));
    out.push(f.data);
    const pad = (512 - (f.data.length % 512)) % 512;
    if (pad) out.push(Buffer.alloc(pad, 0));
  }
  out.push(Buffer.alloc(1024, 0));
  return Buffer.concat(out);
}

function gzip(buf) {
  return zlib.gzipSync(buf, { level: 9 });
}

/** Build an "ar" archive (the outer container of .deb and .ipk files). */
function ar(members) {
  const out = [Buffer.from('!<arch>\n', 'ascii')];
  for (const m of members) {
    const data = Buffer.from(m.data);
    const hdr =
      m.name.padEnd(16, ' ') +
      String(MTIME).padEnd(12, ' ') +
      '0'.padEnd(6, ' ') +
      '0'.padEnd(6, ' ') +
      '100644'.padEnd(8, ' ') +
      String(data.length).padEnd(10, ' ') +
      '`\n';
    if (hdr.length !== 60) throw new Error('bad ar header');
    out.push(Buffer.from(hdr, 'ascii'), data);
    if (data.length % 2) out.push(Buffer.from('\n'));
  }
  return Buffer.concat(out);
}

// ---- Readers -------------------------------------------------------------

const TYPES = { '0': 'file', '\0': 'file', '7': 'file', '1': 'hardlink', '2': 'symlink', '3': 'char', '4': 'block', '5': 'dir', '6': 'fifo' };

function cstr(buf, off, len) {
  const b = buf.subarray(off, off + len);
  const z = b.indexOf(0);
  return (z < 0 ? b : b.subarray(0, z)).toString('utf8');
}

function num(buf, off, len) {
  const t = cstr(buf, off, len).trim();
  return t ? parseInt(t, 8) : 0;
}

/**
 * Read a tar archive (ustar, plus GNU long names and pax path/linkpath).
 * Returns [{ path, type, mode, size, link, data }], path without a leading "./" or "/".
 */
function untar(buf) {
  const out = [];
  let off = 0;
  let longName = null, longLink = null, pax = {};
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = num(h, 124, 12);
    const typeflag = String.fromCharCode(h[156] || 48);
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (typeflag === 'L') { longName = cstr(data, 0, data.length); continue; }
    if (typeflag === 'K') { longLink = cstr(data, 0, data.length); continue; }
    if (typeflag === 'x' || typeflag === 'g') {
      if (typeflag === 'x') {
        pax = {};
        for (const rec of data.toString('utf8').split('\n')) {
          const m = rec.match(/^\d+ ([^=]+)=(.*)$/);
          if (m) pax[m[1]] = m[2];
        }
      }
      continue;
    }
    const prefix = cstr(h, 345, 155);
    let name = pax.path || longName || (prefix ? `${prefix}/${cstr(h, 0, 100)}` : cstr(h, 0, 100));
    const link = pax.linkpath || longLink || cstr(h, 157, 100);
    longName = longLink = null; pax = {};
    const type = TYPES[typeflag] || `unknown(${typeflag})`;
    name = name.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (name === '' || name === '.') continue;
    out.push({ path: name, type, mode: num(h, 100, 8), size, link: type === 'symlink' || type === 'hardlink' ? link : '', data: type === 'file' ? Buffer.from(data) : null });
  }
  return out;
}

function gunzip(buf) {
  return zlib.gunzipSync(buf);
}

/** Read an "ar" archive: [{ name, data }]. */
function unar(buf) {
  if (buf.subarray(0, 8).toString('latin1') !== '!<arch>\n') throw new Error('not an ar archive (an .ipk starts with "!<arch>")');
  const out = [];
  let off = 8;
  while (off + 60 <= buf.length) {
    const hdr = buf.subarray(off, off + 60).toString('latin1');
    const name = hdr.slice(0, 16).trim().replace(/\/$/, '');
    const size = parseInt(hdr.slice(48, 58).trim(), 10);
    if (Number.isNaN(size)) throw new Error('damaged ar archive');
    out.push({ name, data: buf.subarray(off + 60, off + 60 + size) });
    off += 60 + size + (size % 2);
  }
  return out;
}

module.exports = { tar, gzip, ar, untar, gunzip, unar };
