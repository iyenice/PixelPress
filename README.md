# PixelPress

A photo compressor for Windows. It makes JPEG and HEIC photos from phones and cameras much smaller at the same resolution, keeps them visually the same, and keeps their metadata. Batch or single image, no installation.

**Download:** see [Releases](../../releases) for `PixelPress-1.0.0-win-x64.zip`. Unzip anywhere and run `PixelPress.exe`. The app is unsigned, so Windows SmartScreen may ask for "More info" → "Run anyway".

## What it does

- **Compresses with Jpegli** (and optionally MozJPEG, WebP, AVIF, JPEG XL). The default "Instant" speed makes one Jpegli pass at a measured setting. Fast, Balanced and Maximum check every photo with SSIMULACRA2 and Butteraugli and search for the smallest file that still passes.
- **Keeps what belongs to the photo:** EXIF, XMP, IPTC, colour profile, HDR gain maps, data stored after the image (Samsung extras, Android motion-photo video), file dates including "Date created".
- **Auto-rotate:** photos with a rotation tag are turned upright for real, gain map included.
- **Never makes things worse:** a file is kept as it is when the saving is under 5 %, when it is already heavily compressed, or when it was already optimized. Where possible such files get a lossless repack (identical pixels).
- **Safe replacing:** in "Replace originals" mode the new file is written, verified and compared before the original goes to the Recycle Bin. "Undo last batch" puts everything back.
- **Refuses damaged input:** truncated or corrupt JPEGs are left untouched with a clear message; CMYK print files are never converted.
- **Command line:** `pixelpress.cmd <files or folders> [--out folder | --replace] [--speed instant|fast|balanced|max] [--quality 60-95] [--pack auto|smallest|faster|fastest] [--jobs n] [--report file.csv]`.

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
| `src/` | Electron app. `main.js` is the engine, `heic.js` HEIC decode, `renderer.js` / `index.html` / `styles.css` the window |
| `native/` | Own native tools: `ppscore` (quality checker built on libjxl's SSIMULACRA2 and Butteraugli), `ppdate` (Windows creation date) |
| `build/` | Build and packaging scripts, icon, the shipped `README.txt` and `pixelpress.cmd` |
| `tests/` | Regression suite, undo/command-line tests, Windows audit tests, stress test, bug-hunt harness, UI test, reference-run tools and results |

## Building

The encoders are not in this repository; the release zip contains them under `resources/bin` with their licences.

1. `npm install` (only dependency: `libheif-js`).
2. Put the encoder binaries in `bin/` (take them from a release zip, or build them: `build/build.sh` cross-compiles the own tools with MinGW-w64 from libjxl 0.11.1 and MozJPEG 4.1.5).
3. `npx electron .` to run from source, or `build/pack.sh` to package (the script has the author's paths in it; adjust them).

## Tests

```
node tests/run_tests.js          # regression suite
node tests/undo_cli_test.js      # undo, folder structure, command line
node tests/win_audit_test.js     # header parsing, dates, packing, Windows specifics
node tests/stress_test.js <dir>  # stop mid-batch, full disk, name clashes, odd names (needs 12+ JPEGs)
```

On Linux or macOS set `PIXELPRESS_BINMAP` to a JSON map of tool name → native binary path.

The sample photos the regression suite uses are not included (some are personal, the others are third-party test images). `tests/corpus/MANIFEST.sha256` lists their names; tests that need a missing file fail or skip. The stress test and the reference tools work with any folder of photos.

## Status and known limits

Version 1.0.0 is the first stable release. Known limits:

- HEIC → JPEG does not keep the HDR gain map.
- Balanced and Maximum: the Butteraugli check skips up to 511 px at the right and bottom edge.
- Motion-photo data is carried over byte for byte, verified on a Samsung file only.
- Undo covers the last batch only.
- Live Photo pairs are not handled. The app is not code-signed.
- The packaged app was tested mainly through its source on Windows and Linux; see `tests/` for what is covered.

## Licence

PixelPress's own code is under the MIT licence (`LICENSE`). The bundled encoders and libraries keep their own licences; see `THIRD_PARTY.txt`.
