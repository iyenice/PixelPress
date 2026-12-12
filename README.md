# PixelPress

A photo compressor for Windows. It makes JPEG and HEIC photos from phones and cameras much smaller at the same resolution, keeps them visually the same, and keeps their metadata. Batch or single image, no installation.

This repository is source only: there is no ready-to-run download. See **Building** below.

## What it does

- **Compresses with Jpegli** (and optionally MozJPEG, WebP, AVIF, JPEG XL). The default "Instant" speed makes one Jpegli pass at a measured setting. Fast, Balanced and Maximum check every photo with SSIMULACRA2 and Butteraugli and search for the smallest file that still passes.
- **Keeps what belongs to the photo:** EXIF, XMP, IPTC, colour profile, HDR gain maps, data stored after the image (Samsung extras, Android motion-photo video), file dates including "Date created".
- **Auto-rotate:** photos with a rotation tag are turned upright for real, gain map included.
- **Never makes things worse:** a file is kept as it is when the saving is under 5 %, when it is already heavily compressed, or when it was already optimized. Where possible such files get a lossless repack (identical pixels).
- **Safe replacing:** in "Replace originals" mode the new file is written, verified and compared before the original goes to the Recycle Bin. "Undo last batch" puts everything back.
- **Refuses damaged input:** truncated or corrupt JPEGs are left untouched with a clear message; CMYK print files are never converted.
- **Resize and metadata control:** optional resize (long edge, width, height, percent, megapixels; never enlarges), and a choice to keep all metadata, remove only the location, or remove everything except the colour profile. Settings can be saved as named presets.
- **Inputs:** JPEG, HEIC, PNG, WebP and TIFF.
- **Portable:** settings, presets, log, undo record and work files stay in a `data` folder next to `PixelPress.exe`; nothing is written to AppData or the Windows temp folder.
- **Command line:** `pixelpress.cmd <files or folders> [--out folder | --replace] [--speed instant|fast|balanced|max] [--quality 60-95] [--pack auto|smallest|faster|fastest] [--resize long:2048] [--metadata all|no-location|none] [--jobs n] [--report file.csv]`.

`build/README.txt` is the user guide that ships with the app, including the change history.

## Measured results

These are measurements on specific photo sets, not general claims.

- 331 iPhone and camera photos, Instant speed, 8-core laptop: 1124 MB → 614 MB (−45 %) at about 0.2–0.3 s per photo.
- 430 files from 45 camera makers (incl. 98 deliberately malformed files): no wrong or damaged output, no changed original.
- 1,512 full-resolution photos that a photo service had already re-compressed: 4.70 GB → 3.55 GB (−24 %), no errors.
- On already re-compressed photos Instant is less safe (a few results fall below the quality target); use Fast there, it checks each photo.

Result files are in `tests/reference/`.

## Repository layout

| Path | Contents |
|---|---|
| `src/` | Electron app: `main.js` (entrypoint & IPC wiring), `engine/` (modular compression, codec, media/metadata, safety/undo, and CLI submodules), `heic.js` (HEIC decode), `preload.js`, and `renderer.js` / `index.html` / `styles.css` |
| `native/` | Own native tools: `ppscore` (quality checker built on libjxl's SSIMULACRA2 and Butteraugli), `ppdate` (Windows creation date) |
| `build/` | Portable build, packaging, and benchmark scripts, icon, the shipped `README.txt` and `pixelpress.cmd` |
| `tests/` | Standalone audit tests (`audit_fixes_test.js`), regression suite, undo/command-line tests, Windows audit tests, stress test, bug-hunt harness, UI test, reference-run tools and results |
| `.github/workflows/` | CI workflow (`ci.yml`) running syntax checks and standalone tests on Linux and Windows |

## Building

The encoder binaries are not in this repository; `THIRD_PARTY.txt` lists them with versions and licences.

1. `npm install` (runtime dependency: `libheif-js`; dev/packaging tools: `electron`, `@electron/asar`, `resedit`).
2. Put the encoder binaries in `bin/`: `build/build.sh` cross-compiles the own tools (`cjpegli`, `ppscore`, MozJPEG `mozcjpeg`/`djpeg`/`jpegtran`, `ppdate`) with MinGW-w64 from libjxl 0.11.1 and MozJPEG 4.1.5; the others (`cjxl`, `cwebp`, `avifenc`, `oxipng` and their decoders) are the official upstream Windows builds.
3. `npm start` (or `npx electron .`) to run from source, or `build/pack.sh` to package a portable Windows `.zip`.

All build and packaging scripts default to repo-relative paths (staging under `out/`, binaries under `bin/`) and accept environment variable overrides:

- `build/build.sh` & `build/mingw.cmake`: `LIBJXL_SRC`, `MOZJPEG_SRC`, `BUILD_DIR`, `MINGW_PREFIX`, `TOOLCHAIN_FILE`, `BIN_DIR`, `JOBS` (plus `SKIP_LIBJXL=1`, `SKIP_MOZJPEG=1`, `SKIP_PPDATE=1`).
- `build/pack.sh`: `ELECTRON_ZIP`, `OUT_DIR`, `BIN_DIR`, `APP_NAME`, `APP_VERSION`, `DIST_ZIP`, `ASAR_BIN`.
- Benchmark helpers (`build/perf.js`, `build/tune.js`, `build/fixed.py`): `PIXELPRESS_BINMAP`, `LIBJXL_TOOLS_DIR`, `MOZJPEG_BUILD_DIR`, `DIR`, `SAMPLES_DIR` / `ORIG_DIR` / `MINI_DIR`, `OUT_DIR` / `TUNE_DIR`.

## Tests

```
npm test                         # standalone test suites (audit_fixes, engine_unit, heic_unit, renderer_contract, repo_config; no external binaries or corpus needed)
npm run lint:syntax              # syntax-check JS files across src/ (incl. src/engine/), tests/, and build/
node tests/audit_fixes_test.js   # standalone audit regression tests
node tests/run_tests.js          # full corpus regression suite
node tests/undo_cli_test.js      # undo, folder structure, command line
node tests/win_audit_test.js     # header parsing, dates, packing, Windows specifics
node tests/inputs_test.js        # resize, metadata options, WebP and TIFF input
node tests/portable_test.js      # everything stays in the data folder next to the exe
node tests/stress_test.js <dir>  # stop mid-batch, full disk, name clashes, odd names (needs 12+ JPEGs)
```

On Linux or macOS set `PIXELPRESS_BINMAP` to a JSON map of tool name → native binary path.

The sample photos the regression suite uses are not included (some are personal, the others are third-party test images). `tests/corpus/MANIFEST.sha256` lists their names; tests that need a missing file fail or skip. The stress test and the reference tools work with any folder of photos.

## Status and known limits

Version 1.0.0 was the first stable release; 1.0.1 and 1.0.2 are fixes-only updates. 1.1.0 restructures the code into modules without changing results. 1.2.0 adds resize, metadata options, presets and WebP/TIFF input. Known limits:

- HEIC → JPEG does not keep the HDR gain map.
- Balanced and Maximum: the Butteraugli check skips up to 511 px at the right and bottom edge.
- Motion-photo data is carried over byte for byte, verified on a Samsung file only.
- Undo covers the last batch only.
- Live Photo pairs are not handled. The app is not code-signed.
- The packaged app was tested mainly through its source on Windows and Linux; see `tests/` for what is covered.

## Licence

PixelPress's own code is under the MIT licence (`LICENSE`). The bundled encoders and libraries keep their own licences; see `THIRD_PARTY.txt`.
