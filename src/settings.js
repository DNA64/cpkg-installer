'use strict';
// Where the tool keeps its settings: the sources, the console's last address and
// the download cache.
//
// Portable (what the zip is): the data/ folder in the tool's own folder. The
// folder being there is what makes it portable. Nothing is written anywhere else
// on the PC, so the whole folder can be moved, copied or deleted. A new version's
// zip holds only data/README.txt, so unzipping it over the old one keeps everything.
//
// Without a data/ folder (an installed app, later) the user's profile is used:
//   Windows  %APPDATA%\cpkg-installer
//   macOS    ~/Library/Application Support/cpkg-installer
//   Linux    $XDG_CONFIG_HOME/cpkg-installer or ~/.config/cpkg-installer

const fs = require('fs');
const os = require('os');
const path = require('path');

const FILES = ['sources.json', 'last-host.txt'];

function profileDir(env = process.env, platform = process.platform, home = os.homedir()) {
  const base = platform === 'win32' ? env.APPDATA || path.join(home, 'AppData', 'Roaming')
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
      : env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(base, 'cpkg-installer');
}

/** Copy one settings file unless it's there already; source folders become absolute. */
function bring(name, fromDir, toDir) {
  const from = path.join(fromDir, name);
  const to = path.join(toDir, name);
  if (fs.existsSync(to) || !fs.existsSync(from)) return false;
  if (name !== 'sources.json') { fs.copyFileSync(from, to); return true; }
  let list;
  try { list = JSON.parse(fs.readFileSync(from, 'utf8')); } catch { return false; }
  if (!Array.isArray(list)) return false;
  fs.writeFileSync(to, JSON.stringify(list.map((s) => (s.dir ? { ...s, dir: path.resolve(fromDir, s.dir) } : s)), null, 2) + '\n');
  return true;
}

/**
 * The settings folder for the tool in toolDir, made if needed: { dir, portable, brought }.
 * Settings from before 0.38.0 are brought in once: from next to the tool (before
 * 0.37.0), or, for a portable copy, from the profile (0.37.0), whose folder is then
 * removed.
 */
function openSettings(toolDir, profile = profileDir()) {
  const data = path.join(toolDir, 'data');
  const portable = fs.existsSync(data);
  const dir = portable ? data : profile;
  fs.mkdirSync(dir, { recursive: true });
  const brought = FILES.filter((n) => bring(n, toolDir, dir)).map((n) => ({ name: n, from: toolDir }));
  if (portable && FILES.some((n) => fs.existsSync(path.join(profile, n)))) {
    brought.push(...FILES.filter((n) => bring(n, profile, dir)).map((n) => ({ name: n, from: profile })));
    for (const n of [...FILES, 'cache']) fs.rmSync(path.join(profile, n), { recursive: true, force: true });
    try { fs.rmdirSync(profile); } catch { /* something else is in it */ }
  }
  return { dir, portable, brought };
}

module.exports = { profileDir, openSettings };
