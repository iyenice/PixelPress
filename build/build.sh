#!/usr/bin/env bash
# Cross-compile PixelPress's Windows x64 native tools with MinGW-w64:
#   - ppdate.exe                           (native/ppdate.c)
#   - cjpegli.exe, ppscore.exe             (libjxl v0.11.1 + native/ppscore.cc)
#   - mozcjpeg.exe, djpeg.exe, jpegtran.exe (MozJPEG 4.1.5)
#
# Official upstream Windows builds (cjxl, djxl, ssimulacra2, cwebp, dwebp,
# avifenc, avifdec, oxipng) are placed in BIN_DIR separately; see THIRD_PARTY.txt.
#
# Note on ppscore: add native/ppscore.cc as a `ppscore` target in
# $LIBJXL_SRC/tools/CMakeLists.txt (linking jxl_extras_codec, jxl_dec, jxl_cms,
# ssimulacra2/butteraugli sources) before running this script.
#
# Environment variable overrides (all default to repo-relative paths):
#   BUILD_DIR       Intermediate build directory     (default: <repo>/out/native-win)
#   MINGW_PREFIX    Static install prefix for MinGW  (default: $BUILD_DIR/prefix)
#   TOOLCHAIN_FILE  CMake MinGW toolchain file       (default: <repo>/build/mingw.cmake)
#   BIN_DIR         Output directory for .exe files  (default: <repo>/bin)
#   LIBJXL_SRC      Path to libjxl v0.11.1 checkout  (default: <repo>/third_party/libjxl)
#   MOZJPEG_SRC     Path to MozJPEG 4.1.5 checkout   (default: <repo>/third_party/mozjpeg)
#   JOBS            Parallel build jobs              (default: nproc or 2)
#   SKIP_LIBJXL     Set to 1 to skip libjpeg-turbo + libjxl (cjpegli/ppscore)
#   SKIP_MOZJPEG    Set to 1 to skip MozJPEG (mozcjpeg/djpeg/jpegtran)
#   SKIP_PPDATE     Set to 1 to skip ppdate.exe

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

BUILD_DIR="${BUILD_DIR:-$REPO_ROOT/out/native-win}"
MINGW_PREFIX="${MINGW_PREFIX:-$BUILD_DIR/prefix}"
TOOLCHAIN_FILE="${TOOLCHAIN_FILE:-$SCRIPT_DIR/mingw.cmake}"
BIN_DIR="${BIN_DIR:-$REPO_ROOT/bin}"
LIBJXL_SRC="${LIBJXL_SRC:-$REPO_ROOT/third_party/libjxl}"
MOZJPEG_SRC="${MOZJPEG_SRC:-$REPO_ROOT/third_party/mozjpeg}"
JOBS="${JOBS:-$(nproc 2>/dev/null || echo 2)}"

export MINGW_PREFIX
mkdir -p "$BUILD_DIR" "$MINGW_PREFIX" "$BIN_DIR"

# 1) libjpeg-turbo (static) + libjxl tools: cjpegli.exe and ppscore.exe
if [ "${SKIP_LIBJXL:-0}" != "1" ]; then
  if [ ! -d "$LIBJXL_SRC" ]; then
    echo "Error: LIBJXL_SRC not found at '$LIBJXL_SRC' (set LIBJXL_SRC or SKIP_LIBJXL=1)" >&2
    exit 1
  fi

  # 1a) libjpeg-turbo (static) for JPEG decoding in libjxl tools
  JT_BUILD="$BUILD_DIR/jt"
  mkdir -p "$JT_BUILD"
  cmake -S "$LIBJXL_SRC/third_party/libjpeg-turbo" -B "$JT_BUILD" \
    -DCMAKE_TOOLCHAIN_FILE="$TOOLCHAIN_FILE" \
    -DMINGW_PREFIX="$MINGW_PREFIX" \
    -DCMAKE_BUILD_TYPE=Release \
    -DENABLE_SHARED=OFF -DENABLE_STATIC=ON -DWITH_TURBOJPEG=OFF \
    -DCMAKE_INSTALL_PREFIX="$MINGW_PREFIX" \
    -DCMAKE_ASM_NASM_COMPILER=nasm > "$JT_BUILD/cfg.log" 2>&1
  cmake --build "$JT_BUILD" -j"$JOBS" > "$JT_BUILD/make.log" 2>&1
  cmake --install "$JT_BUILD" > "$JT_BUILD/inst.log" 2>&1
  echo "libjpeg-turbo done"

  # 1b) libjxl static tools (cjpegli + ppscore) with bundled png/zlib/brotli/highway/lcms/skcms
  JXL_BUILD="$BUILD_DIR/jxl"
  mkdir -p "$JXL_BUILD"
  cmake -S "$LIBJXL_SRC" -B "$JXL_BUILD" \
    -DCMAKE_TOOLCHAIN_FILE="$TOOLCHAIN_FILE" \
    -DMINGW_PREFIX="$MINGW_PREFIX" \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF -DJPEGXL_STATIC=ON -DBUILD_TESTING=OFF \
    -DJPEGXL_ENABLE_DEVTOOLS=ON -DJPEGXL_ENABLE_BENCHMARK=OFF \
    -DJPEGXL_ENABLE_DOXYGEN=OFF -DJPEGXL_ENABLE_MANPAGES=OFF \
    -DJPEGXL_ENABLE_OPENEXR=OFF -DJPEGXL_ENABLE_SJPEG=OFF -DJPEGXL_ENABLE_JNI=OFF \
    -DJPEGXL_ENABLE_PLUGINS=OFF -DJPEGXL_BUNDLE_LIBPNG=ON \
    -DJPEGXL_ENABLE_TCMALLOC=OFF -DJPEGXL_ENABLE_VIEWERS=OFF \
    -DJPEG_INCLUDE_DIR="$MINGW_PREFIX/include" \
    -DJPEG_LIBRARY="$MINGW_PREFIX/lib/libjpeg.a" > "$JXL_BUILD/cfg.log" 2>&1

  cmake --build "$JXL_BUILD" --target cjpegli -j"$JOBS" > "$JXL_BUILD/make-cjpegli.log" 2>&1
  cp "$JXL_BUILD/tools/cjpegli.exe" "$BIN_DIR/cjpegli.exe"
  echo "cjpegli done"; ls -la "$BIN_DIR/cjpegli.exe"

  if grep -q 'ppscore' "$LIBJXL_SRC/tools/CMakeLists.txt" 2>/dev/null; then
    cmake --build "$JXL_BUILD" --target ppscore -j"$JOBS" > "$JXL_BUILD/make-ppscore.log" 2>&1
    cp "$JXL_BUILD/tools/ppscore.exe" "$BIN_DIR/ppscore.exe"
    echo "ppscore done"; ls -la "$BIN_DIR/ppscore.exe"
  else
    echo "Note: 'ppscore' target not found in $LIBJXL_SRC/tools/CMakeLists.txt; add native/ppscore.cc to build ppscore.exe" >&2
  fi
fi

# 2) MozJPEG 4.1.5 static tools: mozcjpeg.exe (cjpeg), djpeg.exe, jpegtran.exe
if [ "${SKIP_MOZJPEG:-0}" != "1" ]; then
  if [ ! -d "$MOZJPEG_SRC" ]; then
    echo "Error: MOZJPEG_SRC not found at '$MOZJPEG_SRC' (set MOZJPEG_SRC or SKIP_MOZJPEG=1)" >&2
    exit 1
  fi

  MOZ_BUILD="$BUILD_DIR/mozjpeg"
  mkdir -p "$MOZ_BUILD"
  cmake -S "$MOZJPEG_SRC" -B "$MOZ_BUILD" \
    -DCMAKE_TOOLCHAIN_FILE="$TOOLCHAIN_FILE" \
    -DMINGW_PREFIX="$MINGW_PREFIX" \
    -DCMAKE_BUILD_TYPE=Release \
    -DENABLE_SHARED=OFF -DENABLE_STATIC=ON -DWITH_TURBOJPEG=OFF \
    -DPNG_SUPPORTED=OFF -DCMAKE_ASM_NASM_COMPILER=nasm > "$MOZ_BUILD/cfg.log" 2>&1
  cmake --build "$MOZ_BUILD" --target cjpeg-static djpeg-static jpegtran-static -j"$JOBS" > "$MOZ_BUILD/make.log" 2>&1
  cp "$MOZ_BUILD/cjpeg-static.exe" "$BIN_DIR/mozcjpeg.exe"
  cp "$MOZ_BUILD/djpeg-static.exe" "$BIN_DIR/djpeg.exe"
  cp "$MOZ_BUILD/jpegtran-static.exe" "$BIN_DIR/jpegtran.exe"
  echo "MozJPEG done"; ls -la "$BIN_DIR/mozcjpeg.exe" "$BIN_DIR/djpeg.exe" "$BIN_DIR/jpegtran.exe"
fi

# 3) ppdate.exe (Windows CreationTime helper, supports multi-pair batches)
if [ "${SKIP_PPDATE:-0}" != "1" ]; then
  x86_64-w64-mingw32-gcc -O2 -s -static \
    -o "$BIN_DIR/ppdate.exe" "$REPO_ROOT/native/ppdate.c" -lshell32
  echo "ppdate done"; ls -la "$BIN_DIR/ppdate.exe"
fi
