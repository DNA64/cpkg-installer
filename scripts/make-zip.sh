#!/bin/sh
# Makes cpkg-installer-<version>.zip, the download for users: the files in git
# plus the built dist/. Only committed files go in, never your packages, hmods or
# settings. Needs git and zip.
set -eu
cd "$(dirname "$0")/.."
npm run build
V=$(node -p "require('./package.json').version")
Z="$PWD/cpkg-installer-$V.zip"
rm -f "$Z"
T=$(mktemp -d)
git archive --prefix=cpkg-installer/ HEAD | tar x -C "$T"
rm -rf "$T/cpkg-installer/.github" "$T/cpkg-installer/.gitattributes" "$T/cpkg-installer/.gitignore"
cp -r dist "$T/cpkg-installer/dist"
(cd "$T" && zip -qr "$Z" cpkg-installer)
rm -rf "$T"
echo "Made $Z"
