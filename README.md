# cpkg-installer

A (w.i.p.) package manager for the classic mini consoles: install, update and remove mods on a NES Classic, SNES Classic, Super Famicom Classic or Genesis Mini that has been modded with [Hakchi2 CE](https://github.com/TeamShinkansen/Hakchi2-CE).

It works the way Cydia or APT does. Packages have versions and dependencies, come from repositories, and can be removed cleanly. The packages are `.cpkg` files (CommunityPKG: community-powered packages for classic consoles), and [opkg](https://git.yoctoproject.org/opkg) does the installing on the console.

> **This is a proof of concept.** It works on the consoles listed below, but it changes your console's system files, and repositories aren't signed yet. Keep a backup of your saves, and only install packages from people you trust.

## What it does

- **Installs by name** from online repositories such as [ModHubRepo](https://github.com/DNA64/ModHubRepo), with everything a package depends on. Downloads are checked against the repository's index first.
- **Keeps your settings** when a package is updated.
- **Checks before it changes anything:** wrong console, files belonging to another mod, two themes that clash. If a check fails, nothing is installed.
- **Converts `.hmod` files** to packages, with a report of what needs a look.
- **Leaves Hakchi2 CE alone.** Your games, hmods and saves stay as they are.

Tested on the NES Classic (USA), SNES Classic (USA), Super Famicom Classic and Genesis Mini (USA), over USB and Wi-Fi. European consoles should work but haven't been tried. The PlayStation Classic isn't supported.

## Get started

You need [Node.js](https://nodejs.org) 18 or newer, and a console modded with Hakchi2 CE, connected and switched on. Close Hakchi2 CE while you use this.

1. Download `cpkg-installer-<version>.zip` from [Releases](https://github.com/DNA64/cpkg-installer/releases) and unzip it.
2. Open a command prompt in the `cpkg-installer` folder.
3. Set up the console, once:

```
node dist\cpkg-installer.cjs setup
```

4. Add a repository and install something:

```
node dist\cpkg-installer.cjs source add modhub https://dna64.github.io/ModHubRepo/cpkg/
node dist\cpkg-installer.cjs search
node dist\cpkg-installer.cjs install dna64.hello
```

On macOS and Linux, write `dist/cpkg-installer.cjs`.

## Everyday commands

| Command | What it does |
| --- | --- |
| `search theme` | Finds packages in your sources |
| `install <name>` | Installs a package and what it needs |
| `list` | Shows what's installed and where it came from |
| `upgrade` | Updates everything that has a newer version |
| `remove <name>` | Removes a package (`--purge` deletes its settings too) |
| `status` | Shows the console, its free space and whether it's set up |
| `convert` | Turns the `.hmod` files in `hmods` into packages |
| `uninstall-tool` | Takes everything this tool added off the console, once no packages are left |

`--help` lists them all. The [manual](docs/manual.md) explains them, along with converting hmods, making packages and running a repository.

**Portable:** everything the tool keeps is in its own folder, so you can move or copy it. To update, unzip the new version over the old one.

**Console not found?** Over Wi-Fi, give its address once with `--host 192.168.x.x`; it's remembered. Over USB, use a cable that carries data and wait for the console's menu to appear.

## Building from source

```
npm install
npm run build
```

This makes `dist/cpkg-installer.cjs`. The manual covers the [tests and releases](docs/manual.md#development) and the [bundled opkg](docs/manual.md#the-opkg-binary).

## Credits

- **[hakchi](https://github.com/madmonkey1907/hakchi)** by madmonkey, and **[Hakchi2 CE](https://github.com/TeamShinkansen/Hakchi2-CE)** by Team Shinkansen, which make all of this possible. The restart script is adapted from hakchi's.
- **[opkg](https://git.yoctoproject.org/opkg)**, the package manager on the console.
- **[Options Menu](https://github.com/CompCom/OptionsMenu)** by CompCom and DefKorns, whose install script is one of the converter's tests, and **[Theme Selector](https://github.com/DefKorns/om_theme-selector)** by DefKorns, whose theme layout converted themes follow.

## Licence

GPL version 3 only: see [LICENSE](LICENSE). Bundled software and its licences are listed in [THIRD-PARTY.md](THIRD-PARTY.md).

This is a fan project. It isn't affiliated with or endorsed by Nintendo or SEGA. It contains no games and no firmware.
