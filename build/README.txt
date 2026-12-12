PixelPress 1.2.3 - perceptual photo compressor for Windows
==========================================================

Start: unzip anywhere, double-click PixelPress.exe (no installation).
Portable: PixelPress keeps everything it writes for itself - settings, presets, statistics, the
log, the Undo record and its temporary work files - in the "data" folder next to PixelPress.exe.
Nothing goes to AppData or the Windows temp folder. Move or copy the whole PixelPress folder and
the settings go with it; delete the folder and nothing is left behind. (If the folder cannot be
written, for example under Program Files, it falls back to the usual Windows folders.)
Windows SmartScreen may warn because the app is unsigned: "More info" -> "Run anyway".

Quality presets (Settings > Quality target)
- Auto (default): JPEGmini-level. SSIMULACRA2 80 + grain-retention floor + Butteraugli check
  on the riskiest areas. On 56 of your own photos this saved more than JPEGmini at the same
  median score (see the engineering report).
- High (85), Strict (90), Web (75), or any value with the slider.
  Note: a score of 90 is "very high quality", not a guarantee of being visually lossless.

Speed
- Instant (default): like JPEGmini - one Jpegli pass at a measured setting, no quality checks.
  About 0.5 s per photo. On 56 of your photos this setting saved 45% with no photo below
  SSIMULACRA2 78 (JPEGmini: 38% saved, 11 photos below 78).
- Fast: Jpegli only, up to 3 attempts, no Butteraugli check (about 10x faster than 1.1).
- Balanced: Jpegli and MozJPEG compete, one final Butteraugli check.
- Maximum: all enabled encoders, finer search.

Auto-rotate (on by default, Advanced settings)
- Photos with an EXIF rotation/mirror tag are turned upright for real (exact, no resampling)
  and the tag is set to "normal", so every viewer, website and printer shows them correctly.
- Photos with an intact HDR gain map have their gain map rotated along with the photo so it stays
  aligned (if a gain map cannot be rotated, both the photo and gain map keep their original orientation).

What is preserved
- EXIF (camera, date, GPS, exposure, orientation), XMP, IPTC and colour profiles (Display P3).
- iPhone/Android HDR gain maps, when the original still contains them (photo services often
  strip them on export).
- Files already optimized by PixelPress or JPEGmini are left untouched (re-compressing adds loss).
- Damaged/truncated JPEGs are refused instead of re-encoded.

Memory: large photos are scheduled so they fit in about half of your RAM.

Third-party tools and licenses: resources\bin\licenses

Version 1.0.0 is the first stable release (10 Dec 2026). It follows the development builds
numbered 1.0 to 1.4.6 and the 1.5.0 release candidate, and replaces all of them.

What's new in 1.2.2 and 1.2.3
- About page (click the PixelPress logo at the top left, or F1): version, author, licence, links to the source
  code, the licences of the bundled tools, and the data folder.
- LICENSE.txt and THIRD_PARTY.txt are now included next to PixelPress.exe.

What's new in 1.2.1
- Fully portable: settings, presets, log, Undo record, cache and work files are kept in the
  "data" folder next to PixelPress.exe instead of AppData and the Windows temp folder. On the
  first start, settings and presets from an earlier version are copied over from AppData (the
  old copy is not changed). pixelpress.cmd also keeps its status files in data\temp.

What's new in 1.2.0
- Resize (Resize & metadata in the left panel, or --resize): long edge, width, height, percent
  or megapixels. Never enlarges. The HDR layer is resized with the photo. PNG files are not resized.
- Metadata (same place, or --metadata): keep everything (default), remove location (GPS position
  and place names; everything else stays), or remove all (only the colour profile stays; the HDR
  layer goes too because it needs its metadata). Also applied to photos that are not
  re-compressed: those are repacked without changing a pixel.
- Presets: save the current settings under a name and switch between them (Preset in the left
  panel). "Default" restores the factory settings.
- New input formats: WebP and TIFF (8/16-bit grey or RGB, uncompressed, LZW, Deflate, PackBits,
  JPEG). They are converted to JPEG like HEIC. Camera data, colour profile and XMP are carried
  over. Not supported: animated WebP, CMYK / Lab / floating-point TIFF, multi-page TIFF (only the
  largest picture is used).

What's new in 1.1.0 (internal rework, same results)
- The engine was split into modules and the window, HEIC and native code hardened. On 430
  reference photos every output is byte-for-byte the same as with 1.0.1.
- "Date created" also works on paths longer than 260 characters.
- The window runs sandboxed.

What's new in 1.0.2 (one fix)
- Fast / Balanced / Maximum: when every result is turned down by the quality check, the photo
  is now kept (or repacked losslessly) with a note. 1.0.1 reported it as an error and wrote no
  file, which mostly hit black-and-white photos.

What's new in 1.0.1 (fixes only)
- Balanced / Maximum: the Butteraugli check now really runs on black-and-white photos (it was
  silently skipped), and a rejected result is replaced by a properly re-checked one.
- Low-quality JPEGs are checked for damage before they are kept or repacked.
- Adobe colour marker kept on lossless repack and lossless rotation; metadata kept for WebP,
  AVIF and JPEG XL outputs of rotated photos; PNG metadata stored after the image data is read.
- Safer when two copies run (window + command line): work folders, journals and exit files no
  longer collide; the same file listed twice is processed once at a time.
- Replace mode: clearer message and safe recovery if the last rename fails after the original
  went to the Recycle Bin. Stop also stops the quality checker at once.
- Window: batch and single-image runs cannot overlap; quality slider tops out at 95 like the
  command line; the window runs sandboxed and cannot navigate away or open other file types.

What's new in 1.0.0 (stabilisation, no new features)
- Disk-full, missing-file, permission and file-in-use errors are shown in plain words.
- Two batches can never run at the same time; a second one waits for the first.
- New stress test (stop mid-batch, full disk, full temp folder, name clashes, odd and long names).

What's new in 1.4.5 and 1.4.6
- Shorter left panel: "Encoders & formats" is folded (the line shows what is selected) and the
  quality explanation moved into a tooltip.
- A photo that is being read or checked now says so ("Reading file", "Checking file"). Before,
  it kept showing "Waiting for memory" until the first encode started, which looked like a hang
  on large or slow-to-read files.

What's new in 1.4.3 and 1.4.4 (code audit and speed work on Windows)
- Speed: lossless jpegtran fast-path for auto-rotate on MCU-aligned JPEGs (automatic pixel fallback
  otherwise), merged single-pass damage + screenshot check for EXIF-less JPEGs, faster output
  verification (-fast), and full CPU core utilization in CLI mode.
- JPEG packing (--pack auto|smallest|faster|fastest, and Advanced > "JPEG packing"): Auto uses
  Faster (-p 1, ~45% faster encode for ~1.4% size) in Instant mode and Smallest (-p 2) in Fast,
  Balanced, and Maximum modes.
- Files with padding or filler bytes in the header keep their EXIF, XMP, IPTC, colour profile and
  HDR gain map (1.4.2 compressed them but dropped this data). CMYK detection works on them too.
- Samsung-style photos that needed rotating are now rotated.
- "Date created" is also kept on files that are copied unchanged, and is set in batches of up to
  40 files per call (Cancel-safe, with command-line length cap and per-file fallback).
- HEIC photos with very large EXIF no longer fail.
- Window: jobs slider above 8 cores, Compare disabled in replace mode, statistics after Undo.
- PixelPress.exe now shows the right version number.

What's new in 1.4.2 (from a 5,000-file reference run)
- Photos from some Samsung phones and files with padded headers were wrongly refused as "damaged".
- Data stored after the image (Samsung extras, Android motion-photo video) is now carried over
  unchanged instead of being dropped.
- Screenshot detection no longer mistakes photos with a large black or white area for graphics.
- File extensions keep their case (.JPG stays .JPG).

What's new in 1.4
- Fix: in 1.3.0 the Instant mode ran an experimental per-photo check by mistake. It made files
  larger and processing slower. Instant is back to its standard setting.
- Chosen output folder keeps the folder structure of what you dropped.
- Advanced settings: "Keep original if saving is under" and "Don't re-compress JPEGs below quality".
- Undo last batch: removes the outputs, or puts replaced originals back from the Recycle Bin.
- Command line: pixelpress.cmd <files or folders> [--out folder | --replace] [--speed fast]
  [--quality 85] [--pack auto] [--jobs 8] [--report report.csv]. Run "pixelpress --help" for all options.

What's new in 1.3
- Lossless repack: photos that are not re-compressed (already heavily compressed, or under 5 % saving)
  are repacked without changing a single pixel when that saves at least 2 %.
- Screenshot and graphic detection: stricter quality and full colour detail for text and interfaces.
  Photos with camera information are never treated as screenshots.
- File creation date ("Date created") is kept, as well as the modified date.
- Black-and-white photos stay black-and-white when rotated; 4:4:4 colour detail is kept with MozJPEG.
- Damaged JPEGs are left untouched with a clear message; CMYK print files are never converted to RGB.
- Arithmetic-coded JPEGs, wrongly named files (a PNG called .jpg) and very small images are handled.
