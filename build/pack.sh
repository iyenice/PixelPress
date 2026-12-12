#!/usr/bin/env bash
# Package PixelPress into a portable Windows x64 zip archive.
#
# Environment variable overrides (all default to repo-relative paths):
#   OUT_DIR        Output/staging root              (default: <repo>/out)
#   ELECTRON_ZIP   Official Electron win32-x64 zip  (default: $OUT_DIR/electron-win.zip)
#   BIN_DIR        Directory of Windows .exe tools  (default: <repo>/bin)
#   APP_NAME       Packaged folder & exe base name  (default: PixelPress)
#   APP_VERSION    Override version string          (default: package.json version)
#   DIST_ZIP       Final zip archive path           (default: $OUT_DIR/${APP_NAME}-${APP_VERSION}-win-x64.zip)
#   ASAR_BIN       Path to @electron/asar CLI       (default: auto-detected from node_modules / PATH)
#   PYTHON_BIN     Path to Python 3 interpreter     (default: auto-detected python3 / python)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

OUT_DIR="${OUT_DIR:-$REPO_ROOT/out}"
ELECTRON_ZIP="${ELECTRON_ZIP:-$OUT_DIR/electron-win.zip}"
BIN_DIR="${BIN_DIR:-$REPO_ROOT/bin}"
APP_NAME="${APP_NAME:-PixelPress}"
APP_VERSION="${APP_VERSION:-$(node -p "require(process.argv[1]).version" "$REPO_ROOT/package.json")}"
DIST_ZIP="${DIST_ZIP:-$OUT_DIR/${APP_NAME}-${APP_VERSION}-win-x64.zip}"
case "$DIST_ZIP" in
  /* | [A-Za-z]:/* | [A-Za-z]:\\*) ;;
  *) DIST_ZIP="$PWD/$DIST_ZIP" ;;
esac
APP_DIR="$OUT_DIR/$APP_NAME"

PYTHON=""
for py in "${PYTHON_BIN:-}" python3 python; do
  [ -n "$py" ] || continue
  if "$py" -c 'import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)' >/dev/null 2>&1; then
    PYTHON="$py"
    break
  fi
done
if [ -z "$PYTHON" ]; then
  echo "Error: Python 3 interpreter not found (set PYTHON_BIN or install python3/python)" >&2
  exit 1
fi

if [ ! -f "$ELECTRON_ZIP" ]; then
  echo "Error: ELECTRON_ZIP not found at '$ELECTRON_ZIP'" >&2
  exit 1
fi
if [ ! -d "$BIN_DIR" ]; then
  echo "Error: BIN_DIR not found at '$BIN_DIR'" >&2
  exit 1
fi
if [ ! -d "$REPO_ROOT/node_modules" ]; then
  echo "Error: $REPO_ROOT/node_modules not found (run 'npm install' first)" >&2
  exit 1
fi

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pixelpress-stage-XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT

rm -rf "$APP_DIR"
mkdir -p "$APP_DIR"

"$PYTHON" -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$ELECTRON_ZIP" "$APP_DIR"
mv "$APP_DIR/electron.exe" "$APP_DIR/${APP_NAME}.exe"
rm -f "$APP_DIR/resources/default_app.asar"

# Stage src/ recursively (including src/engine/ submodules), package.json, and production node_modules only.
cp -R "$REPO_ROOT/src" "$STAGE_DIR/src"
cp "$REPO_ROOT/package.json" "$STAGE_DIR/package.json"
mkdir -p "$STAGE_DIR/node_modules"

node -e '
const fs = require("fs");
const path = require("path");
const [repoRoot, stageDir] = process.argv.slice(1);
const srcNm = path.join(repoRoot, "node_modules");
const dstNm = path.join(stageDir, "node_modules");
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const seen = new Set();
const queue = Object.keys(pkg.dependencies || {});
while (queue.length) {
  const name = queue.shift();
  if (seen.has(name)) continue;
  seen.add(name);
  const from = path.join(srcNm, name);
  if (!fs.existsSync(from)) {
    console.error("Missing runtime dependency in node_modules:", name);
    process.exit(1);
  }
  const to = path.join(dstNm, name);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, dereference: true });
  const depPkgPath = path.join(from, "package.json");
  if (fs.existsSync(depPkgPath)) {
    const depPkg = JSON.parse(fs.readFileSync(depPkgPath, "utf8"));
    for (const child of Object.keys(depPkg.dependencies || {})) queue.push(child);
  }
}
' "$REPO_ROOT" "$STAGE_DIR"

# Apply production sed hooks to staged src/main.js safely (GNU + BSD sed compatible).
MAIN_JS="$STAGE_DIR/src/main.js"
for pattern in 'PIXELPRESS_TEST) module\.exports' '^else if (!process\.env\.PIXELPRESS_TEST) app\.whenReady' '^const BINMAP = '; do
  if ! grep -q "$pattern" "$MAIN_JS"; then
    echo "Error: expected hook pattern not found in src/main.js: $pattern" >&2
    exit 1
  fi
done

sed '/PIXELPRESS_TEST) module\.exports/d' "$MAIN_JS" > "$MAIN_JS.tmp" && mv "$MAIN_JS.tmp" "$MAIN_JS"
sed 's/^else if (!process\.env\.PIXELPRESS_TEST) app\.whenReady/else app.whenReady/' "$MAIN_JS" > "$MAIN_JS.tmp" && mv "$MAIN_JS.tmp" "$MAIN_JS"
sed 's/^const BINMAP = .*$/const BINMAP = null;/' "$MAIN_JS" > "$MAIN_JS.tmp" && mv "$MAIN_JS.tmp" "$MAIN_JS"
node --check "$MAIN_JS"
for f in "$STAGE_DIR"/src/*.js "$STAGE_DIR"/src/engine/*.js; do
  [ -f "$f" ] && node --check "$f"
done

# Pack resources/app.asar
if [ -n "${ASAR_BIN:-}" ]; then
  "$ASAR_BIN" pack "$STAGE_DIR" "$APP_DIR/resources/app.asar"
elif [ -x "$REPO_ROOT/node_modules/.bin/asar" ]; then
  "$REPO_ROOT/node_modules/.bin/asar" pack "$STAGE_DIR" "$APP_DIR/resources/app.asar"
elif [ -f "$REPO_ROOT/node_modules/@electron/asar/bin/asar.mjs" ]; then
  node "$REPO_ROOT/node_modules/@electron/asar/bin/asar.mjs" pack "$STAGE_DIR" "$APP_DIR/resources/app.asar"
else
  npx --no-install asar pack "$STAGE_DIR" "$APP_DIR/resources/app.asar"
fi

cp -R "$BIN_DIR" "$APP_DIR/resources/bin"
[ -f "$SCRIPT_DIR/README.txt" ] && cp "$SCRIPT_DIR/README.txt" "$APP_DIR/"
[ -f "$SCRIPT_DIR/pixelpress.cmd" ] && cp "$SCRIPT_DIR/pixelpress.cmd" "$APP_DIR/"
[ -f "$REPO_ROOT/THIRD_PARTY.txt" ] && cp "$REPO_ROOT/THIRD_PARTY.txt" "$APP_DIR/"
[ -f "$REPO_ROOT/LICENSE" ] && cp "$REPO_ROOT/LICENSE" "$APP_DIR/LICENSE.txt"

node "$SCRIPT_DIR/setres.mjs" "$APP_DIR/${APP_NAME}.exe" "$STAGE_DIR/package.json"

mkdir -p "$(dirname "$DIST_ZIP")"
rm -f "$DIST_ZIP"
if command -v zip >/dev/null 2>&1; then
  (cd "$OUT_DIR" && zip -qr -9 "$DIST_ZIP" "$APP_NAME")
else
  "$PYTHON" -c '
import os, sys, zipfile
out_dir, app_name, dist_zip = sys.argv[1:4]
root = os.path.join(out_dir, app_name)
with zipfile.ZipFile(dist_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for dirpath, _, filenames in os.walk(root):
        for fn in filenames:
            full = os.path.join(dirpath, fn)
            zf.write(full, os.path.relpath(full, out_dir).replace(os.sep, "/"))
' "$OUT_DIR" "$APP_NAME" "$DIST_ZIP"
fi

ls -la "$DIST_ZIP"
