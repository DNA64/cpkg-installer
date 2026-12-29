'use strict';
// Where a package may put its files, worked out from the console's own mounts.
//
// Under hakchi, "/" is an overlayfs whose writes land in /var/lib/hakchi/rootfs,
// and /var/lib is the data partition. Everything else that is mounted on top
// (the games folder, menu strings, /var itself, /tmp, /media, ...) is either a
// RAM disk, a bind mount from somewhere else, or not part of the system at all.
// A file installed there would be lost at reboot or land in the wrong place.
// Rule: a path is allowed only if the deepest mount that contains it is "/" or
// /var/lib.

const ALLOWED_MOUNTS = ['/', '/var/lib'];

// Always refused, whatever is mounted on this console right now: RAM disks and
// virtual filesystems, the external storage mount point (content for a drive
// goes through a drive dest instead), and hakchi's view of the stock firmware.
const ALWAYS_REFUSED = [
  ['/media', 'the external storage mount point (drive content goes through a drive dest)'],
  ['/tmp', 'a RAM disk (lost at reboot)'],
  ['/run', 'a RAM disk (lost at reboot)'],
  ['/dev', 'device files'],
  ['/proc', 'a virtual filesystem'],
  ['/sys', 'a virtual filesystem'],
  ['/newroot', 'the stock firmware (read-only)'],
  ['/var/squashfs', 'the stock firmware (read-only)'],
];

/** Parse /proc/mounts into [{ device, path, type, options }]. */
function parseMounts(text) {
  const unescape = (s) => s.replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
  return text
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length >= 4)
    .map(([device, p, type, options]) => ({ device, path: unescape(p), type, options }));
}

function under(p, mount) {
  return mount === '/' || p === mount || p.startsWith(mount + '/');
}

/** The deepest mount that contains a path (the last one listed wins, as in the kernel). */
function mountFor(p, mounts) {
  let best = null;
  for (const m of mounts) {
    if (!under(p, m.path)) continue;
    if (!best || m.path.length >= best.path.length) best = m;
  }
  return best;
}

/** The overlay that "/" is, if any: { upper, lower }. */
function rootOverlay(mounts) {
  const roots = mounts.filter((m) => m.path === '/');
  const ov = roots.reverse().find((m) => /overlay/.test(m.type));
  if (!ov) return null;
  const opt = (k) => (ov.options.match(new RegExp(`(?:^|,)${k}=([^,]+)`)) || [])[1];
  return { upper: opt('upperdir'), lower: opt('lowerdir') };
}

/**
 * Check a package's file paths against the console's mounts.
 * Returns [{ path, mount, reason }] for every path that is not allowed.
 */
function checkPaths(paths, mounts) {
  const bad = [];
  for (const raw of paths) {
    const p = '/' + raw.replace(/^\.?\/+/, '');
    const fixed = ALWAYS_REFUSED.find(([prefix]) => under(p, prefix));
    if (fixed) {
      bad.push({ path: p, mount: fixed[0], reason: `${p} is inside ${fixed[0]}, which is ${fixed[1]}` });
      continue;
    }
    if (under(p, '/var') && !under(p, '/var/lib')) {
      bad.push({ path: p, mount: '/var', reason: `${p} is in /var outside /var/lib, which is a RAM disk (lost at reboot)` });
      continue;
    }
    const m = mountFor(p, mounts);
    if (!m || ALLOWED_MOUNTS.includes(m.path)) continue;
    const what =
      m.type === 'tmpfs' ? 'a RAM disk (lost at reboot)'
        : m.path === '/media' ? 'external storage'
          : `a separate ${m.type} mount (${m.device})`;
    bad.push({ path: p, mount: m.path, reason: `${p} is inside ${m.path}, which is ${what}` });
  }
  return bad;
}

module.exports = { parseMounts, mountFor, rootOverlay, checkPaths, ALLOWED_MOUNTS, ALWAYS_REFUSED };
