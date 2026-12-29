#!/bin/sh
# Builds console/opkg: a static ARMv7 opkg that runs on the NES Classic, SNES
# Classic and Genesis Mini without needing any of the console's own libraries.
#
# Needs: Linux, git, cmake, make, python3 + pip. The C compiler is Zig (from pip),
# used as a cross-compiler with musl libc built in.
# Run from the repository folder:  sh scripts/build-opkg.sh
set -eu

OPKG_TAG=v0.9.0          # https://git.yoctoproject.org/opkg
LIBARCHIVE_TAG=v3.7.9    # https://github.com/libarchive/libarchive
ZLIB_TAG=v1.3.1          # https://github.com/madler/zlib
ZIG_VERSION=0.17.1       # https://pypi.org/project/ziglang/
TARGET="arm-linux-musleabi"
CPU="generic+v7a"        # plain ARMv7-A: no NEON or CPU-specific extras

HERE=$(cd "$(dirname "$0")/.." && pwd)
WORK=${WORK:-$HERE/build}
PREFIX=$WORK/prefix
mkdir -p "$WORK/tc" "$PREFIX"

python3 -m pip install --quiet "ziglang==$ZIG_VERSION" 2>/dev/null \
  || python3 -m pip install --quiet --break-system-packages "ziglang==$ZIG_VERSION"

cat > "$WORK/tc/cc" <<EOF
#!/bin/sh
exec python3 -m ziglang cc -target $TARGET -mcpu=$CPU "\$@"
EOF
printf '#!/bin/sh\nexec python3 -m ziglang ar "$@"\n' > "$WORK/tc/ar"
printf '#!/bin/sh\nexec python3 -m ziglang ranlib "$@"\n' > "$WORK/tc/ranlib"
chmod +x "$WORK/tc/"*
CC=$WORK/tc/cc; AR=$WORK/tc/ar; RANLIB=$WORK/tc/ranlib
export CC AR RANLIB

fetch() { # url tag dir
  [ -d "$WORK/$3" ] || git -c advice.detachedHead=false clone -q --depth 1 --branch "$2" "$1" "$WORK/$3"
}
fetch https://github.com/madler/zlib "$ZLIB_TAG" zlib
fetch https://github.com/libarchive/libarchive "$LIBARCHIVE_TAG" libarchive
fetch https://git.yoctoproject.org/opkg "$OPKG_TAG" opkg

# Local fixes to opkg, applied once (scripts/patches/opkg-*.patch):
#   0001: on remove, delete symlinks to directories before empty directories,
#         so a directory holding such a link is removed too.
for p in "$HERE"/scripts/patches/opkg-*.patch; do
  [ -f "$p" ] || continue
  if git -C "$WORK/opkg" apply --check "$p" 2>/dev/null; then
    git -C "$WORK/opkg" apply "$p" && echo "== applied $(basename "$p")"
  elif git -C "$WORK/opkg" apply --reverse --check "$p" 2>/dev/null; then
    echo "== already applied $(basename "$p")"
  else
    echo "Patch $(basename "$p") does not apply" >&2; exit 1
  fi
done

CROSS="-DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=arm -DCMAKE_C_COMPILER=$CC -DCMAKE_AR=$AR -DCMAKE_RANLIB=$RANLIB -DCMAKE_BUILD_TYPE=MinSizeRel -DCMAKE_FIND_ROOT_PATH=$PREFIX -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=ONLY -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=ONLY"

echo "== zlib"
(cd "$WORK/zlib" && CFLAGS=-Os ./configure --static --prefix="$PREFIX" >/dev/null && make -j2 libz.a >/dev/null && make install >/dev/null)

echo "== libarchive (gzip only)"
mkdir -p "$WORK/libarchive/b"
(cd "$WORK/libarchive/b" && cmake .. $CROSS -DCMAKE_INSTALL_PREFIX="$PREFIX" -DCMAKE_PREFIX_PATH="$PREFIX" \
  -DBUILD_SHARED_LIBS=OFF -DENABLE_TEST=OFF -DENABLE_TAR=OFF -DENABLE_CPIO=OFF -DENABLE_CAT=OFF -DENABLE_UNZIP=OFF \
  -DENABLE_OPENSSL=OFF -DENABLE_MBEDTLS=OFF -DENABLE_NETTLE=OFF -DENABLE_LIBB2=OFF -DENABLE_LZ4=OFF -DENABLE_LZO=OFF \
  -DENABLE_LZMA=OFF -DENABLE_ZSTD=OFF -DENABLE_BZip2=OFF -DENABLE_LIBXML2=OFF -DENABLE_EXPAT=OFF -DENABLE_PCREPOSIX=OFF \
  -DENABLE_PCRE2POSIX=OFF -DENABLE_ICONV=OFF -DENABLE_ACL=OFF -DENABLE_XATTR=OFF -DENABLE_CNG=OFF -DENABLE_WERROR=OFF \
  -DENABLE_ZLIB=ON >/dev/null && make -j2 archive_static >/dev/null && make install >/dev/null 2>&1 || true)
test -f "$PREFIX/lib/libarchive.a"

echo "== opkg"
rm -rf "$WORK/opkg/b" && mkdir -p "$WORK/opkg/b"
(cd "$WORK/opkg/b" && cmake .. $CROSS \
  -DCMAKE_C_FLAGS="-I$PREFIX/include -Os" \
  -DLibArchive_LIBRARY="$PREFIX/lib/libarchive.a" -DLibArchive_INCLUDE_DIR="$PREFIX/include" \
  -DCMAKE_C_STANDARD_LIBRARIES="$PREFIX/lib/libz.a" -DCMAKE_EXE_LINKER_FLAGS="-static -s" \
  -DSTATIC_LIBOPKG=ON -DBUILD_SHARED_LIBS=OFF -DWITH_XZ=OFF -DWITH_CURL=OFF -DWITH_GPGME=OFF \
  -DUSE_ACL=OFF -DUSE_XATTR=OFF -DUSE_SOLVER_LIBSOLV=OFF -DWITH_SHA256=ON >/dev/null && make -j2 opkg >/dev/null)

mkdir -p "$HERE/console"
cp "$WORK/opkg/b/src/opkg" "$HERE/console/opkg"
echo "Built $HERE/console/opkg"
file "$HERE/console/opkg" 2>/dev/null || true
if command -v qemu-arm >/dev/null; then qemu-arm "$HERE/console/opkg" --version; fi
