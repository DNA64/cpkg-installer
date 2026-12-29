# cpkg-installer manual

The details behind the [README](../README.md). On Windows, commands start with `node dist\cpkg-installer.cjs`.

## Converting hmods

Put `.hmod` files in the `hmods` folder, then:

```
node dist\cpkg-installer.cjs convert
```

That converts every `.hmod` in `hmods`. To convert one, name it: `convert hmods\my_mod.hmod`. Each one becomes a package folder (`packages\<Package>\`, ready to edit and `build` again), a `.cpkg`, and a report (`<Package>.conversion.txt`), all in the `packages` folder (`--out` puts them elsewhere).

**Missing information.** When an hmod doesn't say its name, creator, version, category, description, licence, homepage or maintainer, `convert` asks for each one. Press Enter to skip a question (it stays blank), or type `!` to skip the rest. The same information can be given up front with `--name`, `--creator`, `--version`, `--category`, `--description`, `--license`, `--homepage` and `--maintainer`; `--no-prompt` never asks.

**Unknown authors.** A package whose creator isn't known gets an ID in the reserved `unknown` namespace, such as `unknown.cool-mod`, so it's clear nobody has claimed it. `check` warns about such packages. Give `--creator` (or `--id`) to put it in the author's namespace.

**Readmes.** Every package carries a readme in Hakchi2 CE's style (front matter, then text) as `CONTROL/readme.md`; on the console opkg keeps it as `/var/lib/opkg/info/<Package>.readme.md`. `convert` uses the hmod's readme with its front matter completed (`Name`, `Creator`, `Category`, `Version`, `Console`, `License`, `Homepage`, plus any other fields it had), or makes one if the hmod has none. Unknown fields are left blank, and the version is 1.0.0 if none is known. `build` adds a readme made from the control fields to a folder that has none (and saves it there, to edit), and `check` warns about a `.cpkg` without one.

Every line of the report is `ok`, `REVIEW` (the converter made a guess, or found something it won't convert by itself), `ERROR` (it can't be a package as it is; nothing is built) or `FIX` (something it can correct, but only if you say so).

### Menu paths and fixes

The consoles keep their menus in different folders, and hakchi's console code isn't always the folder's name:

| Console | Menu folder |
| --- | --- |
| NES / Famicom | `/usr/share/clover-ui` |
| SNES (USA) | `/usr/share/ui/snes-usa` (`/etc/clover/ui` says `snes-usa`) |
| SNES (Europe) | `/usr/share/ui/snes-eur` (not seen on a console yet) |
| Super Famicom (hakchi calls it `snes-jpn`) | `/usr/share/ui/shvc` (`/etc/clover/ui` says `shvc`) |
| Genesis / Mega Drive | no clover menu |

`src/paths.js` is the console path database: these folders, and the files inside them that mods change (`resources/sprites/packed.png`, `resources/layout/asset/sprite/wallpaper/wall.png`, the strings files…), each marked as seen in a survey, confirmed by hand, or assumed. `convert` checks every menu path an hmod installs to or bind-mounts over against it, and works out the `Console` field from the paths that really exist on each console. It proposes fixes for:

- a folder name that's nearly right (`asset/sprites/` where the menu has `asset/sprite/`);
- a bind mount of a file the package has under a slightly different name;
- a menu folder that's only right on some consoles: `/usr/share/ui/$sftype-$sfregion` is `snes-jpn` on a Super Famicom, which doesn't exist. The fix uses `$CONSOLE_UI` from console-base's `/usr/lib/console/paths` instead (scripts that read `/etc/clover/ui` are already right on every SNES);
- files kept in `/usr/share/clover-ui` only to be bind-mounted elsewhere: that's the NES menu's own folder, and two themes keeping files there would own the same files, so they move to `/usr/share/themes/<nes or snes>/<Package>/`, Theme Selector's layout;
- a preinit script whose name says it's for debugging;
- theme files that replace the menu's own files, whether at the top of the hmod (`resources/…`, which would otherwise land in `/resources` at the console's root) or copied over `/usr/share/clover-ui`. A package can't overwrite firmware files: the installer refuses, and on hakchi's overlay removing the package would delete the originals. The fix keeps them in `/usr/share/themes/<nes or snes>/<Package>/` and adds a boot hook that bind-mounts them over the menu's files at boot (through `$CONSOLE_UI`), so removing the package brings the originals back. New files the menu doesn't have go straight into its folder.

**Batches.** Converting several hmods at once goes on past one that fails, and ends with a summary (one line per hmod: its package, errors, things to review and open fixes), also saved as `packages\conversion-summary.txt`.

**Links on Windows.** Windows can't create symbolic links without Developer Mode, so `convert` keeps any links it can't make in `CONTROL/symlinks` (one `path -> target` per line), and `build` turns them back into real links in the `.cpkg`.

**The console's data folder.** Files an hmod puts in `/var/lib/clover` (saves and game flags, such as the Star Fox 2 unlock `StarFox-TheEnd.txt`) belong to the player once they're there. The package keeps a copy in `/usr/lib/<Package>/defaults/`, and its postinst puts each one in place only when it's missing. Nothing ever removes them: taking away an unlock flag could lock the game again.

**Options Menu add-ons.** The Options Menu (Category `Options Menu`) gets `Provides: options-menu`; its add-ons (Category `Options Menu - …`, or files in `/etc/options_menu/`) get `Depends: options-menu`. Installing an add-on by name brings the menu from the sources, and the menu can't be removed from under its add-ons.

**Empty folders.** git doesn't store empty folders, so `convert` also lists them in `CONTROL/dirs` and `build` puts them back. A package folder can go into a central repository such as ModHubRepo and build the same there. `dist/cpkg-ci.cjs` (source `src/ci.js`) is the tool ModHubRepo's workflows run: it checks pull requests, publishes releases and writes the index.

**Execute bits on Windows.** Windows keeps no execute bits either, so a package folder converted or copied there would lose them, and its programs wouldn't start. `convert` lists the executables in `CONTROL/modes` (one path per line), and `build` marks them executable again, along with any file that starts like a program (ELF) or a script (`#!`) and everything in `bin/`, `sbin/` and `etc/init.d/`.

Install scripts can copy whole folders (`copy "$transferpath/resources" "$rootfs/usr/share/clover-ui/"`): hakchi's `copy` is rsync, so `dir` goes inside the target and `dir/` puts its contents there. After an install, the installer says so when no restart is needed. hakchi's `transfer_default` (its default copy) and `for … do mkdir … done` loops are understood too, and preinit scripts are recognised by hakchi's own naming: `b` or `p` and four hexadecimal digits (`pe9af_retroarch`, `pa441_silent_cursor`).

When you run `convert` in a console window, it shows each fix and asks before making it. `--fix 1,3` or `--fix all` makes them without asking, and `--no-prompt` never asks (the report lists the fixes and the `--fix` to use).

`paths` shows the database. `paths --scan`, with a console connected, checks the database against that console and saves its whole menu folder as `ui-<type>.txt`. Those files go in `scans/`, and `node scripts/import-scans.js` turns them into `src/ui-scans.js`, the database's file lists. Scanned so far: `nes-usa`, `snes-usa`, `snes-jpn` and `md-usa` (no menu folder). A scanned console is checked against its own scan, where every folder is fully known, so paths that differ by region show up: the Super Famicom's fonts are `l.fnt`, `m.fnt`, `s.fnt` where the US SNES has `l.font`, `m.font`, `s.font`, and its region script is `env_jpn.lua`. Consoles not scanned yet (`snes-eur`, `nes-eur`, the Famicom) are checked against everything their family is known to have, where only the folders that differ by region (`resources/strings/`, `resources/scripts/env/`) count as not fully known. A file name only counts as a near miss when it differs by case, a plural `s` or its extension (`strings.lng` on an NES, whose menu uses `strings.json`); `pole05.png` is a new file, not a misspelt `pole01.png`.

What it does with each part of an hmod:

| hmod | Package |
| --- | --- |
| file name, if it's already a Package ID (`author.name`) | `Package`; otherwise one is suggested from Creator and Name, for review |
| readme front matter `Name`, `Creator`, `Category`, `Version` | `Display-Name`, `Creator`, `Section`, `Version` (a date becomes `YYYYMMDD`) |
| `Depends`, `Conflicts` in the front matter | copied, for review (they need Package IDs) |
| the readme's first paragraph and first link | `Description` and `Homepage`, for review |
| files | the package's files; `bin`, `sbin`, `usr/bin`, `usr/sbin` and `etc/init.d` made executable as hakchi does; Windows line endings fixed in scripts |
| menu paths (`usr/share/clover-ui`, `usr/share/ui/…`) in files and boot scripts | checked against the console path database; the `Console` field, for review; fixes proposed (above) |
| programs or libraries (ELF files) | `Architecture: classic-armv7`, for review (glibc 2.22 at most) |
| `etc/preinit.d/p????_*` | boot hooks in `etc/console/boot.d/`, run by console-base at every boot with hakchi's functions loaded, and `Restart: console`; for review |
| an `install` script that only copies the hmod's own files (`copy "$transferpath/…" "$rootfs/…"`, `"$preinitpath"`, or a path in a variable such as `local savepath=$mountpoint/var/lib/…`), makes folders, sets or unsets `cfg_` settings, deletes files and returns | followed: each file goes where the script put it (a preinit script becomes a boot hook), files it never copies are left out when it returns non-zero (hakchi skipped them too), settings are set at the start of the boot hook, and files it deleted make a `preinst` that refuses to install while they exist |
| an `uninstall` script that only removes files and settings | nothing needed: opkg removes the files itself |
| other `install`, `uninstall` or `transfer` scripts | not converted; kept as `CONTROL/hmod-<name>.orig` for the author, for review |
| top-level readme and `.txt`/`.md` files, nested `.hmod` files | left out, as hakchi does |
| files in the games folder, hakchi's usb-gadget script, `/tmp`, `/var` outside `/var/lib` | errors |
| scripts that write to a disk or flash device (`dd of=/dev/…`, `sfdisk`, `mkfs`, …), such as an SD card preparation tool | an error: a one-time job for Hakchi2 CE, not a package |
| `rm "$transferpath/…"` in the install script | those files are left out (hakchi never copied them) |
| `etc/preinit.d/b????_*` (function libraries) | kept in `/etc/preinit.d`: hakchi's `script_init` loads every b-script in each hakchi command (`hakchi`, `chmenu`, …) and in boot hooks. Only `p????_*` scripts become boot hooks |
| scripts that edit hakchi's own commands (`/bin/chmenu` and the like) | REVIEW: needs hand-made postinst/prerm scripts |
| a helper in the install script that copies a config file only when it isn't there yet (`[ -f "$rootfs/$1" ] \|\| copy "$1" "$rootfs/$1"`) | `CONTROL/conffiles`: opkg keeps an edited copy on upgrades, and `install` keeps a copy already on the console (it sets it aside and puts it back over the package's default) |
| `echo "line" >> "$rootfs/etc/…"` (with a `sed … /d` that removes it first) | a generated `postinst` that adds the line once and a `prerm` that takes it out: the file is shared with other packages, so the package can't own it |
| an uninstall script that removes files the mod made while running (under `/var` or `/usr/var`) | a generated `postrm` that removes them; never hakchi's, the system's or the menu's files |
| menu files other mods often bind-mount over (`strings.*`, `packed.png`, `wall.png`, `title.font`) | allowed, for review: on a console where something covers them, the installer refuses them |
| a readme whose front matter has a blank line before it | read anyway, for review (Hakchi2 CE ignores it) |

Options: `--id`, `--console`, `--name`, `--creator`, `--version`, `--category`, `--description`, `--license`, `--homepage` and `--maintainer "Name <address>"` set those fields, and `--no-build` only writes the folder. There is no licence in an hmod, so each converted package needs one: given at the prompt, with `--license`, or added to `CONTROL/control` and `CONTROL/readme.md`.

## The first real package: Copyleft Text+

`examples\copyleft-text-plus` is the `copyleft_text_plus` hmod converted by hand, for the US NES and SNES (English menus only). It adds the hakchi version and the storage space to the menu's Legal Notices page, at every boot:

```
node dist\cpkg-installer.cjs build examples\copyleft-text-plus --out packages
node dist\cpkg-installer.cjs install packages\dna64.copyleft-text-plus_1.0.1_all.cpkg
```

It asks for a console restart, which the tool does by memboot. Uninstall the hmod version in Hakchi2 CE first: the package refuses to install while either copyleft hmod (`p7071_copyleft` or `p8026_copyleft` in `/etc/preinit.d`) is still on the console.

| hmod | Package |
| --- | --- |
| `copyleft_text_plus.hmod` | `dna64.copyleft-text-plus` 1.0.1, `Console: nes-usa, snes-usa` (English menus only), `Section: system`, `Restart: console` |
| preinit script `etc/preinit.d/p8026_copyleft` | boot hook `etc/console/boot.d/50-dna64.copyleft-text-plus`, run by console-base at boot: plain paths instead of `$mountpoint/...`, `mount -o bind` instead of hakchi's `mount_bind`; the text and the `sed` edit are unchanged |
| `install` (deletes older copyleft preinit scripts) | `CONTROL/preinst`, which refuses while either hmod version is installed |

## Commands

| Command | What it does |
| --- | --- |
| `setup` | Puts opkg and the console base on the console. Run once. `install` updates the console base by itself when this tool has a newer one (packages may need it), and `status` shows whether it's up to date. |
| `install <file.cpkg or folder>...` | Installs or upgrades packages. If opkg stops part-way (a package's `preinst` refuses, say), the tool removes what it left half-installed. A folder means every `.cpkg` in it. `--repo <folder>` adds a folder to take dependencies from, `--internal` keeps content off the drive, `--reinstall` installs again, `--no-restart` skips the restart. |
| `remove <package or file.cpkg>...` | Removes packages (by name, or by the `.cpkg` file they came from), plus their own content packages. `--autoremove` also removes dependencies nothing needs any more. Refused when a package that stays depends on one being removed (by name or by what it provides): remove them together. `remove --all` removes every package but the console base (asks first; `--yes` doesn't). Config files you changed stay on the console and a later install uses them again; `--purge` deletes them too (for a Wi-Fi package that includes the saved networks). |
| `list` | Shows what is installed, and where: `root` (the system), `content` (internal storage) or `drive`. |
| `info <package>` | Shows a package's details and files. |
| `restart` / `restart --ui` | Restarts the console by memboot, or only the menu. |
| `run "<command>"` | Runs a shell command on the console. |
| `status` | Shows the console type, free space, the drive and package counts. |
| `list --built [--check]` | Lists the `.cpkg` files in the `packages` folder (no console needed). With `--check` and a console connected, it also says which are installed, installed in an older or newer version, or not installed. |
| `clean <name>…` / `clean --all` | Deletes built packages from the `packages` folder: each one's `.cpkg`, package folder and report. It lists what it will delete and asks first (`--yes` doesn't ask). It never touches the console or the `hmods` folder. |
| `paths` / `paths --scan` | Shows the console path database; with `--scan`, checks it against the connected console and saves its menu folder listing. |
| `uninstall-tool` | Removes opkg and the console base, once no other packages are installed. |
| `check <file.cpkg>...` | Checks packages against the format's rules, on the PC only. |
| `build <folder> --out <folder>` | Makes `.cpkg` files from a folder, on the PC only. |

## Package files: .cpkg

Packages have the extension `.cpkg` (CommunityPKG: community-powered packages for classic consoles). Inside, a `.cpkg` is a standard opkg package, the format known as `.ipk`, so other opkg and Debian tools can still read one. Everything built since 0.34.0 is a `.cpkg`. The tool itself was called ipk-installer until 0.35.0; the first command run on a console takes over what the old one kept there (its settings, and which source each package came from). Existing `.ipk` files still install, and sources that list them still work; building a package again replaces its old `.ipk` in the folder.

## Sources: installing by name

A source is a folder of `.cpkg` files with an opkg index, or a web address that holds one (an online repository). The `packages` folder is always the source called `local`.

```
node dist\cpkg-installer.cjs index                      writes packages\Packages and Packages.gz
node dist\cpkg-installer.cjs source add test D:\repo   adds another folder as the source "test"
node dist\cpkg-installer.cjs source add hub https://dna64.github.io/cpk-test-repo/ipk/   adds an online repository
node dist\cpkg-installer.cjs sources                    lists them
node dist\cpkg-installer.cjs search theme               finds packages in every source (--check: what's installed)
node dist\cpkg-installer.cjs install dna64.wpa-supplicant
node dist\cpkg-installer.cjs upgrade                    upgrades everything that has a newer version in its own source
```

`install <name>` takes the newest version from the sources, with whatever it depends on. When two sources have the package, it asks you to choose with `--from <source>`. `index --commit <id>` records in the index the commit the packages were built from. Without an index (or with one older than the folder), a local folder is read from its `.cpkg` files directly.

**Portable.** Everything the tool keeps is in its own folder: your sources, the console's last address and downloads in `data`, your builds in `packages`, your hmods in `hmods`. Nothing goes into your Windows profile. Move or copy the whole folder and it all comes along; source folders inside it are found again too.

**To update,** unzip the new version over the old one and let it replace files. The zip never holds your sources, packages or hmods, so they stay. If you'd rather keep each version in a folder of its own, copy `data`, `packages` and `hmods` across.

**Online repositories.** The address is the folder that holds `Packages.gz` (or `Packages`). `sources`, `search`, `install` and `upgrade` fetch each online index first; when a repository can't be reached, the last copy (in `data/cache/<name>/`) is used, with a note. A package is downloaded only when it's installed (with whatever it depends on), and only used if its size and SHA-256 match the index; otherwise nothing is installed. Downloads stay in `data/cache/<name>/files/` and are reused while they still match. Only `https://` addresses (plain `http://` only on this PC, for testing). An index entry's `Filename` may be a full address, so packages can live elsewhere, such as GitHub release assets (redirects are followed): `index --release-url https://github.com/<owner>/<repo>/releases/download` writes entries pointing at `<url>/<Package>_<Version>/<file>`, one release per package version. The console never needs internet access: the PC downloads and pushes as always. Indexes aren't signed yet.

**Pinning.** Every installed package remembers where it came from (shown under From in `list`; kept on the console in `/var/lib/opkg/cpkg-installer.origins`):

- Upgrades only come from that source, even when another has the same package in a newer version; `upgrade` mentions it and how to switch: `install <name> --from <source>` (it asks first).
- Local builds (from the `packages` folder, or a `.cpkg` file named directly) are never replaced by a source: remove them first.
- A package installed from a source can't be replaced by a local build either, and the same package is never installed from two sources.

**Local builds of a repository's package.** When a source other than `local` has a package, `build` and `convert` give your local build of it a version ending in `~local` (`1.0.1~local`), which counts as just below `1.0.1` and shows it's a local build.

## Themes: Covers and Theme Selector

A package that lays its files over the system's (a theme) says so in its control file:

```
Covers: $CONSOLE_UI/resources/sprites/packed.png, $CONSOLE_UI/resources/layout/asset/sprite/wallpaper/wall.png
```

`$CONSOLE_UI` is the menu's folder on any console; plain paths work too (the Genesis has no clover menu). `convert` writes `Covers` from the files a theme's boot script lays over the menu. Before installing, the installer refuses a package that:

- covers a file another installed package covers ("defkorns.theme also changes sprites/packed.png. Remove it first"), or one installed with it;
- covers a file something is already mounted over (usually a theme hmod): it names the mount's source and lists the installed hmods to uninstall in Hakchi2 CE.

**Theme Selector.** Converted themes keep their files in Theme Selector's layout, `/usr/share/themes/<nes|snes>/<Package>/resources/…`, stored once. Their boot script first checks for a theme manager (`/etc/preinit.d/b8024_themeselector`, or `/etc/console/theme-manager`; a package can also declare `Provides: menu-theme-manager`): with one installed, the theme does nothing itself and is picked in Theme Selector, and themes can be installed side by side. Without one, the theme lays itself over the menu as before.

## Safety checks before anything is installed

A file already on the console that opkg doesn't own is a clash, except when it is byte for byte the package's own copy and lies outside the root overlay (in `/var/lib`, say): the package then takes it over, which changes nothing. On the root overlay it stays a clash, because removing the package would also hide the firmware's copy of the file.

**Leftovers from hmods.** hakchi keeps every change to the firmware in its own layer, `/var/lib/hakchi/rootfs`. A theme package lays its files over the menu at boot, so a file an earlier hmod left in the menu (for example one its uninstall script missed) is hidden while the package is installed, and shows again when the package is removed. Before installing, `install` looks for such files at the menu paths the package covers, lists them, and asks whether to move them aside. They go to a dated folder in `/var/lib/cpkg-installer/leftovers/` (not deleted), and the tool prints the command that puts them back. `--remove-leftovers` moves them without asking.

Every package is checked on the PC first. If any check fails, nothing is installed.

- The package itself: gzip compression, a Package ID, a valid version, architecture `all` or `classic-armv7`, no device files, hard links, setuid or setgid bits, and no Windows line endings in scripts.
- The right console: a package's `Console` field must include this console.
- The path rule: system packages may only put files where they survive a restart and land in the right place (the overlay or `/var/lib`). `/tmp`, `/var` outside `/var/lib`, `/media`, the games folder and the files hakchi bind-mounts are refused. The rule is worked out from the console's own mounts.
- Hakchi's and the hmods' files: opkg only knows the files it installed itself, so the tool refuses to overwrite any existing file opkg doesn't own.
- Content packages: only plain files, only under `/content/<Package>/`, and no scripts.

## Making packages

A package folder holds `CONTROL/control` and the files to install, laid out as they go on the console:

```
examples\notes\
  CONTROL\control
  usr\bin\dna64-notes
  usr\share\dna64-notes\pages\1.txt
```

Optional: `CONTROL\preinst`, `postinst`, `prerm`, `postrm` (shell scripts) and `CONTROL\conffiles` (files the user may edit, one per line). Files in `bin`, `sbin`, `usr/bin`, `usr/sbin` and `etc/init.d` are made executable.

 The fields in `CONTROL/control`:

| Field | What it holds |
| --- | --- |
| `Package` | The Package ID, `author.name`: lowercase letters, digits, hyphens and dots. It never changes. |
| `Version` | As in Debian: `1.2.0`, or `1.2.0-r1` when only the packaging changed. |
| `Architecture` | `all`, or `classic-armv7` when it holds compiled programs (glibc 2.22 at most). |
| `Description` | A short summary, then more lines indented by one space. |
| `Maintainer` | `Name <address>` |
| `Section` | One of `cores`, `emulators`, `themes`, `ui`, `tools`, `system`, `content`, `games`. |
| `License` | An SPDX name, such as `MIT` or `GPL-3.0-only`. |
| `Console` | `all`, families (`nes`, `snes`, `md`) or types (`nes-usa`, `snes-jpn`, …), separated by commas. |
| `Depends`, `Recommends`, `Conflicts`, `Provides` | As in opkg. |
| `Restart` | `none`, `ui` or `console`: what the package needs when it's removed. |
| `Data-Paths` | Folders to split into a content package (below). |
| `Install-Location` | `internal` keeps content off the drive. |
| `Covers` | For themes: the files it lays over the menu's (above). |
| `Display-Name`, `Creator`, `Homepage` | Shown to people. |

The first four are required; `check` warns when one of the next four is missing.

`build` does two things for you:

- **Console** becomes a dependency on the console's virtual packages: `Console: nes, snes` adds `Depends: console-family-nes | console-family-snes`.
- **Data-Paths** splits bulky folders into a separate content package (`<Package>-content`). The content goes onto the drive when one is mounted (a drive with a `hakchi` folder at `/media`), otherwise onto internal storage. The program package gets a link to `/var/content/<Package>-content/...` in place of the folder, and lists the content in `Recommends`.

## What it puts on the console

| Path | What |
| --- | --- |
| `/var/lib/cpkg-installer` | opkg and its settings |
| `/var/lib/opkg` | the database of system packages |
| `/var/lib/packages` | content packages kept internally, with their database; the temporary feed during installs |
| `/media/hakchi/packages` | content packages on the drive, with their database |
| `/var/content` | links to each content package, rebuilt at every boot |
| `console-base` | `/usr/lib/console/link-content`, `/usr/lib/console/paths` (sets `CONSOLE_TYPE`, `CONSOLE_FAMILY` and `CONSOLE_UI`, the menu's folder), `/etc/init.d/S05console-base`, `/etc/console/boot.d/` |
| `console-<type>` | `/etc/console/type` |

`uninstall-tool` removes all of it.

## Restarting the console

`install` and `upgrade` always restart the console once something was installed or changed (`--no-restart` skips it): boot hooks, init scripts and background programs only start cleanly from a fresh boot. `remove` restarts only as the packages ask (`Restart:`).

`restart`, and installs, use a memboot: the kernel is loaded with kexec and started without a power cycle, as Hakchi2 CE does. The kernel's own restart hangs these consoles.

The tool runs its own copy of hakchi's memboot (`src/memboot.sh`), with one change. hakchi switches USB off only after `umount -a -r`, when `/sys` is already unmounted, so USB is never actually switched off and the new kernel starts with the USB link still live. Every so often that left the NES Classic hung with no picture, and Windows reporting "USB device not recognized". The tool switches USB off while `/sys` is still mounted.

`restart --ui` (and packages with `Restart: ui`) stops the menu, waits until nothing is using the screen any more (up to 10 s, then it's ended), and only then starts it. hakchi's own `uistart` starts the new menu straight away, which on the Super Famicom gives error C8.

Each restart is logged on the console in `/var/lib/cpkg-installer/restart.log`. If a restart hangs and you power-cycle the console, the next command shows that log and keeps it as `restart-failed-<time>.log`.

## The opkg binary

`console/opkg` is opkg 0.9.0 with one fix (`scripts/patches/`), built as a static ARMv7 program by `scripts/build-opkg.sh`. Its SHA-256 is `d4b705abf5d84de00f6c5af0e1cab18ca8e1016c35fe6c191f46e488f807effc`. The script gives the same file, byte for byte. opkg is licensed under GPL-2.0-or-later.

The tool also works around two other opkg behaviours found while building it:

- With `--autoremove`, opkg 0.9.0 reports failure whenever a package depends on a virtual package or on one of several alternatives, which every `Console` field creates. So the tool works out what to autoremove itself.
- Removing two packages that share a folder in one opkg run left the folder behind. So the tool removes packages one run at a time.

## Development

`npm install`, then `npm run build` makes `dist/`. The tests (`npm test`) need Linux with `qemu-user`, so the ARM opkg can run: they go through the whole flow over SSH against an emulated console. The central repository's checks need a copy of [ModHubStudio](https://github.com/DNA64/ModHubStudio) with its packages installed (`STUDIO=<folder>`); without it those tests are skipped.

To release a version: raise `version` in `package.json` and `package-lock.json`, add it to `CHANGELOG.md`, and publish a GitHub release tagged `v<version>`. The Release workflow tests it, builds the zip and attaches it.
