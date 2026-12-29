'use strict';
// The console base packages this tool installs on a Hakchi2 CE console:
//   console-base     the /var/content links and the boot hook folder (Essential)
//   console-<type>   the console's identity, with its virtual packages
// They stand in for the future console base that replaces hakchi.

const { makeCpkg, CONSOLE_TYPES } = require('./package');
const { pathsScript } = require('./paths');

const BASE_VERSION = '0.2.0';
const MAINTAINER = 'cpkg-installer <4770097+DNA64@users.noreply.github.com>';

// Links /var/content/<Package> to each content package, wherever it is installed.
// SYSROOT and DRIVE are only set when testing on a PC.
const LINK_CONTENT = `#!/bin/sh
# Part of console-base: link /var/content/<Package> to every installed content
# package, on the drive or on internal storage. Runs at boot and after installs.
R="\${SYSROOT:-}"
DRIVE="\${DRIVE:-/media/hakchi/packages}"
LINKS="$R/var/content"
mkdir -p "$LINKS" || exit 0
for l in "$LINKS"/*; do [ -L "$l" ] && rm -f "$l"; done
for d in "$R/var/lib/packages/content" "$DRIVE/content"; do
  [ -d "$d" ] || continue
  for p in "$d"/*; do
    [ -d "$p" ] && ln -sfn "$p" "$LINKS/\${p##*/}"
  done
done
exit 0
`;

// Started by the console's init (rcS runs /etc/init.d/S??* with "start").
const INIT_SCRIPT = `#!/bin/sh
# Part of console-base: at boot, link content packages into /var/content and
# run the packages' boot hooks from /etc/console/boot.d (NN-<Package>, in order).
case "$1" in
  start|"") ;;
  *) exit 0 ;;
esac
/usr/lib/console/link-content
for h in /etc/console/boot.d/[0-9][0-9]-*; do
  [ -f "$h" ] && sh "$h" start
done
exit 0
`;

function basePackages(type) {
  const family = CONSOLE_TYPES[type];
  if (!family) throw new Error(`Unknown console type "${type}"`);
  const base = makeCpkg(
    {
      Package: 'console-base',
      Version: BASE_VERSION,
      Architecture: 'all',
      Maintainer: MAINTAINER,
      Description: 'Console base for CommunityPKG packages on Hakchi2 CE\nLinks content packages into /var/content, runs boot hooks from\n/etc/console/boot.d, and says where the menu is (/usr/lib/console/paths).',
      Section: 'system',
      Essential: 'yes',
      License: 'GPL-2.0-only',
      Console: 'all',
    },
    {},
    [
      { path: 'usr/lib/console/link-content', data: Buffer.from(LINK_CONTENT), mode: 0o755 },
      { path: 'etc/init.d/S05console-base', data: Buffer.from(INIT_SCRIPT), mode: 0o755 },
      { path: 'usr/lib/console/paths', data: Buffer.from(pathsScript()), mode: 0o644 },
      { path: 'etc/console/boot.d/README', data: Buffer.from('Boot hooks: NN-<Package> scripts, run in order at every boot with "start".\n'), mode: 0o644 },
    ],
  );
  const id = makeCpkg(
    {
      Package: `console-${type}`,
      Version: BASE_VERSION,
      Provides: `console-family-${family}, console-classic`,
      Architecture: 'all',
      Maintainer: MAINTAINER,
      Description: `Identifies this console as ${type}`,
      Section: 'system',
      License: 'GPL-2.0-only',
      Console: type,
    },
    {},
    [{ path: 'etc/console/type', data: Buffer.from(`${type}\n`), mode: 0o644 }],
  );
  return [base, id];
}

module.exports = { basePackages, BASE_VERSION, LINK_CONTENT };
