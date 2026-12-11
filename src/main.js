'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { spawn } = require('child_process');
const crypto = require('crypto');

const INPUT_EXT = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.heic', '.heif']);
const HEIC_EXT = new Set(['.heic', '.heif']);
const heic = require('./heic');

// ---------------------------------------------------------------- binaries
function binDir() {
  return app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(__dirname, '..', 'bin');
}
const BINMAP = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : null; // test harness only
const exe = (n) => (BINMAP ? BINMAP[n] : path.join(binDir(), n + '.exe'));

/** Run a tool with cwd = per-image temp folder. Every file argument is a short
 *  ASCII name in that folder, so Turkish / non-ASCII Windows paths never reach
 *  the C/C++ command-line tools. */
// Per-tool timing (count, total ms) for profiling.
let PROFILE = {};
const resetProfile = () => { PROFILE = {}; };
const getProfile = () => Object.fromEntries(Object.entries(PROFILE).map(([k, v]) => [k, `${v.n}x ${(v.ms / 1000).toFixed(1)}s`]));
function run(name, args, cwd, timeoutMs = 10 * 60 * 1000, noCancel = false) {
  const t0 = Date.now();
  return runRaw(name, args, cwd, timeoutMs, noCancel).then((r) => {
    const p = PROFILE[name] || (PROFILE[name] = { n: 0, ms: 0 }); p.n++; p.ms += Date.now() - t0;
    return r;
  });
}
const NULDEV = process.platform === 'win32' ? 'NUL' : '/dev/null';
const CHILDREN = new Set(); // running encoder processes, so Cancel can stop them
function runRaw(name, args, cwd, timeoutMs, noCancel = false) {
  return new Promise((resolve) => {
    let out = '', err = '';
    let p;
    try { p = spawn(exe(name), args, { cwd, windowsHide: true }); }
    catch (e) { return resolve({ code: -1, out, err: String(e) }); }
    if (!noCancel) { CHILDREN.add(p); p.on('close', () => CHILDREN.delete(p)); p.on('error', () => CHILDREN.delete(p)); }
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: String(e) }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}
const tail = (r) => (r.err || r.out || 'failed').trim().split(/\r?\n/).slice(-2).join(' ');

// ---------------------------------------------------------------- window
let win;
function createWindow() {
  win = new BrowserWindow({
    width: 1240, height: 800, minWidth: 960, minHeight: 620,
    backgroundColor: '#0f1115', title: 'PixelPress', autoHideMenuBar: true, icon: path.join(__dirname, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, 'index.html'));
}
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}
const mkWorkDir = () => fsp.mkdtemp(path.join(os.tmpdir(), `pixelpress-${process.pid}-`));
function logLine(t) {
  if (process.env.PIXELPRESS_TEST) return;
  try {
    const f = path.join(app.getPath('userData'), 'pixelpress.log');
    try { if (fs.statSync(f).size > 2e6) fs.renameSync(f, f + '.old'); } catch {}
    fs.appendFileSync(f, `${new Date().toISOString()} ${t}\n`);
  } catch {}
}
/** Work folders left in %TEMP% by a crash or power cut. Skips non-directories and folders
 *  owned by a still-running CLI/GUI process (pixelpress-<pid>-*). */
function cleanStaleTemp() {
  try {
    for (const n of fs.readdirSync(os.tmpdir())) {
      if (!/^pixelpress-/.test(n)) continue;
      const full = path.join(os.tmpdir(), n);
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (!st.isDirectory()) continue;
      const m = /^pixelpress-(\d+)-/.exec(n);
      if (m && isPidAlive(Number(m[1]))) continue;
      try { fs.rmSync(full, { recursive: true, force: true }); } catch {}
    }
  } catch {}
}
// Command line: "PixelPress.exe --cli <files or folders> [options]" (see runCli). No window, and it
// may run next to an open PixelPress window, so it takes no single-instance lock.
const CLI_AT = process.env.PIXELPRESS_TEST ? -1 : process.argv.indexOf('--cli');
const IS_CLI = CLI_AT >= 0;
if (IS_CLI) { try { app.disableHardwareAcceleration(); } catch {} }
if (IS_CLI) { /* no lock */ }
else if (!process.env.PIXELPRESS_TEST && !process.env.PIXELPRESS_E2E && !app.requestSingleInstanceLock()) app.quit();
else if (!process.env.PIXELPRESS_TEST) app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
if (!process.env.PIXELPRESS_TEST) process.on('uncaughtException', (e) => logLine('uncaught: ' + (e && e.stack || e)));
if (IS_CLI) app.whenReady().then(async () => {
  let code = 1;
  try { code = await runCli(process.argv.slice(CLI_AT + 1)); } catch (e) { console.log('Error: ' + (e && e.message || e)); }
  if (process.env.PP_EXIT_FILE) { try { fs.writeFileSync(process.env.PP_EXIT_FILE, String(code)); } catch {} }
  const flush = (s) => new Promise((res) => { if (!s || s.destroyed || !s.writable) return res(); try { s.write('', () => res()); } catch { res(); } });
  await Promise.race([Promise.all([flush(process.stdout), flush(process.stderr)]), new Promise((res) => setTimeout(res, 500))]);
  app.exit(code);
});
else if (!process.env.PIXELPRESS_TEST) app.whenReady().then(() => {
  cleanStaleTemp();
  logLine(`start ${app.getVersion()} ${os.release()} ${os.cpus().length} cores ${Math.round(os.totalmem() / 1e9)} GB`);
  createWindow();
  const r = journalRecover();
  if (r) {
    const msg = `The last batch was interrupted after ${r.done} of ${r.total} photos.` +
      (r.finished ? ` ${r.finished} half-finished file(s) were completed.` : '') +
      (r.removed ? ` ${r.removed} unfinished temporary file(s) were removed; their originals are untouched.` : '') +
      ' Photos not listed as finished were not changed.';
    dialog.showMessageBox(win, { type: 'info', title: 'PixelPress', message: 'Previous batch interrupted', detail: msg });
  }
});
app.on('window-all-closed', () => { if (!IS_CLI) app.quit(); });

// ---------------------------------------------------------------- files
const BACKUP_DIR = 'PixelPress originals';
const pathKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
async function expandPaths(paths) {
  const files = [];
  const seenFiles = new Set();
  const seenDirs = new Set();
  async function walk(p, top) {
    let st;
    try { st = await fsp.stat(p); } catch { return; }
    if (st.isDirectory()) {
      const name = path.basename(p).toLowerCase();
      if (name === BACKUP_DIR.toLowerCase() || (!top && name === 'compressed')) return; // our own output / backup folders
      const real = pathKey(await fsp.realpath(p).catch(() => p));
      if (seenDirs.has(real)) return;
      seenDirs.add(real);
      let entries;
      try { entries = await fsp.readdir(p); } catch { return; }
      for (const e of entries) await walk(path.join(p, e), false);
    } else if (INPUT_EXT.has(path.extname(p).toLowerCase())) {
      const fk = pathKey(p);
      if (seenFiles.has(fk)) return;
      seenFiles.add(fk);
      // rel: sub-path below the dropped folder (incl. its own name), used to mirror the folder
      // tree inside a chosen output folder. Files dropped directly have none.
      files.push({ path: p, size: st.size, rel: root ? path.relative(path.dirname(root), path.dirname(p)) : '' });
    }
  }
  let root = null;
  for (const p of paths) {
    let isDir = false; try { isDir = (await fsp.stat(p)).isDirectory(); } catch {}
    root = isDir ? p : null;
    await walk(p, true);
  }
  return files;
}

const reservedNames = new Set(); // output paths picked by a worker but not written yet
const taken = (p) => fs.existsSync(p) || fs.existsSync(p + '.pixelpress-part') || reservedNames.has(p.toLowerCase());
async function uniquePath(p) {
  let c = p;
  if (taken(c)) {
    const dir = path.dirname(p), ext = path.extname(p), stem = path.basename(p, ext);
    for (let i = 2; ; i++) { c = path.join(dir, `${stem} (${i})${ext}`); if (!taken(c)) break; }
  }
  reservedNames.add(c.toLowerCase());
  return c;
}

const isSof = (m) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
/** Walk JPEG header segments from SOI up to SOS/EOI, tolerating 0xFF fill bytes,
 *  standalone markers (0x00, 0x01, 0xD0..0xD7, 0xD8), and extraneous padding bytes
 *  between markers. Calls onSeg(marker, offset, len) where offset points to the 0xFF
 *  marker byte and len >= 2 is fully within buf. Return a non-undefined value to stop early. */
function walkJpegHeader(buf, onSeg, onSos) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 1 < buf.length) {
    if (buf[i] !== 0xff) {
      const n = buf.indexOf(0xff, i);
      if (n < 0) break;
      i = n;
    }
    while (i + 1 < buf.length && buf[i + 1] === 0xff) i++;
    if (i + 1 >= buf.length) break;
    const m = buf[i + 1];
    if (m === 0xd9) break;
    if (m === 0x00 || m === 0x01 || m === 0xd8 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    if (m === 0xda) return onSos && i + 4 <= buf.length ? onSos(i) : undefined;
    if (i + 4 > buf.length) break;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) break;
    const r = onSeg(m, i, len);
    if (r !== undefined) return r;
    i += 2 + len;
  }
  return undefined;
}

/** EXIF orientation of a JPEG (1 = normal). */
function jpegOrientation(buf) {
  return walkJpegHeader(buf, (marker, i, len) => {
    if (marker !== 0xe1 || len < 16 || buf.toString('latin1', i + 4, i + 9) !== 'Exif\0') return undefined;
    const t = i + 10, end = i + 2 + len;
    const ord = buf.toString('ascii', t, t + 2);
    if (ord !== 'II' && ord !== 'MM') return 1;
    const le = ord === 'II';
    const r16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
    const r32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
    try {
      const ifd = t + r32(t + 4);
      if (ifd < t || ifd + 2 > end) return 1;
      const n = r16(ifd);
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (e + 12 > end) break;
        if (r16(e) === 0x0112) { const v = r16(e + 8); return v >= 1 && v <= 8 ? v : 1; }
      }
    } catch { /* damaged EXIF: treat as upright */ }
    return 1;
  }) || 1;
}

/** Split a JPEG into marker segments up to SOS. Returns { segs:[{marker, buf}], rest } */
function jpegSegments(buf) {
  const segs = [];
  return walkJpegHeader(
    buf,
    (marker, i, len) => { segs.push({ marker, buf: buf.subarray(i, i + 2 + len) }); },
    (i) => ({ segs, rest: buf.subarray(i) })
  ) || null;
}
const segIs = (s, m, sig) => s.marker === m && s.buf.toString('latin1', 4, 4 + sig.length) === sig;

/** Copy EXIF, XMP and IPTC from the original JPEG into an encoded JPEG
 *  (cjpegli/MozJPEG keep pixels + ICC but drop these). MPF (multi-picture /
 *  gain-map index) is deliberately not copied: its offsets would be invalid. */
const ISO_GAINMAP = 'urn:iso:std:iso:ts:21496:-1\0'; // ISO HDR gain-map marker (iPhone 17, Android)
function metaSegmentsFromJpeg(srcBuf) {
  const src = jpegSegments(srcBuf);
  if (!src) return null;
  return src.segs.filter((s) => segIs(s, 0xe1, 'Exif\0') || segIs(s, 0xe1, 'http://ns.adobe.com/') || segIs(s, 0xed, 'Photoshop 3.0') || segIs(s, 0xe2, 'ICC_PROFILE') || segIs(s, 0xe2, ISO_GAINMAP));
}
function iccSegments(icc) {
  const max = 65519 - 14, n = Math.ceil(icc.length / max), out = [];
  for (let k = 0; k < n; k++) {
    const part = icc.subarray(k * max, (k + 1) * max);
    const h = Buffer.alloc(4 + 14); h[0] = 0xff; h[1] = 0xe2; h.writeUInt16BE(part.length + 16, 2);
    h.write('ICC_PROFILE\0', 4, 'latin1'); h[16] = k + 1; h[17] = n;
    out.push({ marker: 0xe2, buf: Buffer.concat([h, part]) });
  }
  return out;
}
function transplantJpegMetadata(srcBufOrSegs, outBuf) {
  const segsIn = Array.isArray(srcBufOrSegs) ? srcBufOrSegs : metaSegmentsFromJpeg(srcBufOrSegs);
  const out = jpegSegments(outBuf);
  if (!segsIn || !out) return outBuf;
  const exif = segsIn.filter((s) => segIs(s, 0xe1, 'Exif\0'));
  const xmp = segsIn.filter((s) => segIs(s, 0xe1, 'http://ns.adobe.com/'));
  const iptc = segsIn.filter((s) => segIs(s, 0xed, 'Photoshop 3.0'));
  const icc = segsIn.filter((s) => segIs(s, 0xe2, 'ICC_PROFILE'));
  const iso = segsIn.filter((s) => segIs(s, 0xe2, ISO_GAINMAP));
  const outHasIcc = out.segs.some((s) => segIs(s, 0xe2, 'ICC_PROFILE'));
  if (!exif.length && !xmp.length && !iptc.length && !iso.length && (outHasIcc || !icc.length)) return outBuf;
  // Keep the encoder's tables/frame; drop its JFIF (Exif must follow SOI) and any APP1/APP13 it wrote.
  const keep = out.segs.filter((s) => !(s.marker === 0xe0 || s.marker === 0xe1 || s.marker === 0xed || segIs(s, 0xe2, 'MPF\0') || segIs(s, 0xe2, ISO_GAINMAP)));
  const parts = [Buffer.from([0xff, 0xd8]), ...exif.map((s) => s.buf), ...xmp.map((s) => s.buf), ...iso.map((s) => s.buf),
    ...(outHasIcc ? [] : icc.map((s) => s.buf)), ...iptc.map((s) => s.buf), ...keep.map((s) => s.buf), out.rest];
  return Buffer.concat(parts);
}

/** EXIF (eXIf / ImageMagick raw profile) and ICC (iCCP) from a PNG, as JPEG segments. */
/** Multi-Picture Format (MPF): HDR gain maps (iPhone, Android Ultra HDR) and other
 *  secondary images are stored after the primary JPEG and indexed by an APP2 "MPF"
 *  segment. Returns null when absent or when the secondary images are missing
 *  (e.g. stripped by a photo service) - a dangling index is then dropped, not copied. */
/** Offset just past the main image's end marker (EOI), or -1. Walks segments and scans. */
function jpegEnd(buf) {
  try {
    if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return -1;
    let i = 2;
    while (i + 2 <= buf.length) {
      if (buf[i] !== 0xff) { const n = buf.indexOf(0xff, i); if (n < 0) return -1; i = n; continue; }
      const m = buf[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m === 0xd9) return i + 2;
      if (m === 0x00 || (m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0xd8) { i += 2; continue; }
      if (i + 4 > buf.length) return -1;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2 || i + 2 + len > buf.length) return -1;
      i += 2 + len;
      if (m === 0xda) { // entropy-coded data: run to the next real marker
        for (;;) {
          const n = buf.indexOf(0xff, i);
          if (n < 0 || n + 1 >= buf.length) return -1;
          const x = buf[n + 1];
          if (x === 0x00 || (x >= 0xd0 && x <= 0xd7)) { i = n + 2; continue; }
          if (x === 0xff) { i = n + 1; continue; }
          i = n; break;
        }
      }
    }
  } catch {}
  return -1;
}
/** Data stored after the image (and after its gain map): Samsung extras, Android motion-photo
 *  video, camera-specific blocks. Their internal offsets count from the end of the file, so the
 *  block is carried over byte for byte. Pure padding is not kept. */
function jpegTrailer(buf, mpf) {
  let end = jpegEnd(buf);
  if (end < 0) return null;
  if (mpf && !mpf.invalid && mpf.end > end) end = mpf.end;
  if (end >= buf.length) return null;
  const t = buf.subarray(end);
  let meaningful = 0;
  for (let k = 0; k < t.length && meaningful < 16; k++) if (t[k] !== 0x00 && t[k] !== 0xff && t[k] !== 0x20 && t[k] !== 0x0a && t[k] !== 0x0d) meaningful++;
  return meaningful >= 16 ? Buffer.from(t) : null;
}
/** Decoder messages that do not mean damaged picture data (they appear in files straight from
 *  some cameras and phones): Samsung's non-standard scan header, padding bytes between header
 *  segments, an unusual JFIF version number. Everything else counts as damage. */
const BENIGN_JPEG_MSG = [
  /^Invalid SOS parameters for sequential JPEG$/,
  /^Corrupt JPEG data: \d+ extraneous bytes before marker 0x(db|e[0-9a-f]|fe|c[0-2]|dd)$/i,
  /^Warning: unknown JFIF revision number/,
];
function jpegCheckResult(r) {
  const lines = String(r.err || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (lines.some((l) => /Premature end of JPEG file/i.test(l))) return 'truncated';
  const bad = lines.filter((l) => !BENIGN_JPEG_MSG.some((re) => re.test(l)));
  if (bad.length || (r.code !== 0 && r.code !== 2) || (r.code === 2 && !lines.length)) return 'damaged';
  return lines.length ? 'quirk' : 'ok';
}
function extractMpf(buf) {
  const j = jpegSegments(buf);
  if (!j) return null;
  const seg = j.segs.find((s) => segIs(s, 0xe2, 'MPF\0'));
  if (!seg) return null;
  const segPos = seg.buf.byteOffset - buf.byteOffset;
  const hdrPos = segPos + 8;
  const d = seg.buf.subarray(8);
  const le = d.toString('latin1', 0, 2) === 'II';
  const r16 = (o) => (le ? d.readUInt16LE(o) : d.readUInt16BE(o));
  const r32 = (o) => (le ? d.readUInt32LE(o) : d.readUInt32BE(o));
  try {
    const ifd = r32(4), n = r16(ifd);
    let entOff = -1, count = 0;
    for (let k = 0; k < n; k++) {
      const e = ifd + 2 + k * 12;
      if (r16(e) === 0xb002) { count = r32(e + 4) / 16; entOff = r32(e + 8); }
    }
    if (entOff < 0 || !Number.isInteger(count) || count < 2 || entOff + count * 16 > d.length) return { invalid: true };
    const secondaries = [];
    let end = 0;
    for (let k = 1; k < count; k++) {
      const o = entOff + k * 16, size = r32(o + 4), off = r32(o + 8);
      const abs = hdrPos + off;
      if (!off || size < 4 || abs + size > buf.length || buf[abs] !== 0xff || buf[abs + 1] !== 0xd8) return { invalid: true };
      secondaries.push(Buffer.from(buf.subarray(abs, abs + size)));
      end = Math.max(end, abs + size);
    }
    return { seg: Buffer.from(seg.buf), le, entOff, count, secondaries, end };
  } catch { return { invalid: true }; }
}

/** Re-attach MPF secondary images (gain map) after a newly encoded primary,
 *  rewriting the MP entry sizes/offsets for the new layout. */
function attachMpf(primary, mpf) {
  const j = jpegSegments(primary);
  if (!j || !mpf || mpf.invalid) return primary;
  const segs = j.segs.slice();
  // Place MPF after the leading APP0/APP1 block (where camera files keep it).
  let at = 0;
  while (at < segs.length && (segs[at].marker === 0xe0 || segs[at].marker === 0xe1)) at++;
  const seg = Buffer.from(mpf.seg);
  segs.splice(at, 0, { marker: 0xe2, buf: seg });
  // Patch the MP entries BEFORE assembling the file (Buffer.concat copies).
  let segPos = 2; for (let k = 0; k < at; k++) segPos += segs[k].buf.length;
  const hdrPos = segPos + 8;
  const primaryLen = 2 + segs.reduce((a, x) => a + x.buf.length, 0) + j.rest.length;
  const d = seg.subarray(8);
  const w32 = (o, v) => (mpf.le ? d.writeUInt32LE(v, o) : d.writeUInt32BE(v, o));
  w32(mpf.entOff + 4, primaryLen); w32(mpf.entOff + 8, 0);
  let pos = primaryLen;
  for (let k = 1; k < mpf.count; k++) {
    w32(mpf.entOff + k * 16 + 4, mpf.secondaries[k - 1].length);
    w32(mpf.entOff + k * 16 + 8, pos - hdrPos);
    pos += mpf.secondaries[k - 1].length;
  }
  const head = Buffer.concat([Buffer.from([0xff, 0xd8]), ...segs.map((x) => x.buf)]);
  return Buffer.concat([head, j.rest, ...mpf.secondaries]);
}

/** Rotate every MPF secondary image (HDR gain map, depth map) with the same EXIF transform
 *  as the main photo, so the gain map stays aligned after auto-rotate. Pixels are turned
 *  exactly; the small gain map is re-encoded at (at least) its original quality, and all its
 *  metadata segments (Apple/ISO gain-map XMP, ICC, ...) are kept byte for byte.
 *  Returns new secondaries, or null if any image could not be handled (then nothing is rotated). */
async function rotateSecondaries(mpf, o, tmp) {
  const out = [];
  for (let k = 0; k < mpf.secondaries.length; k++) {
    const src = mpf.secondaries[k];
    const j = jpegSegments(src);
    if (!j) return null;
    const inF = `sec${k}.jpg`, pnm = `sec${k}.pnm`, rot = `sec${k}r.pnm`, enc = `sec${k}r.jpg`;
    await fsp.writeFile(path.join(tmp, inF), src);
    const d = await slotted(1, () => run('djpeg', ['-outfile', pnm, inF], tmp));
    if (d.code !== 0) return null;
    const img = readPnm(await fsp.readFile(path.join(tmp, pnm)));
    const up = orientPixels(img, o);
    let pnmOut;
    if (img.c === 1) {
      const g = Buffer.allocUnsafe(up.w * up.h);
      for (let i = 0, q = 0; q < g.length; i += 4, q++) g[q] = up.rgba[i];
      pnmOut = Buffer.concat([Buffer.from(`P5\n${up.w} ${up.h}\n255\n`, 'ascii'), g]);
    } else {
      const c = Buffer.allocUnsafe(up.w * up.h * 3);
      for (let i = 0, q = 0; q < c.length; i += 4, q += 3) { c[q] = up.rgba[i]; c[q + 1] = up.rgba[i + 1]; c[q + 2] = up.rgba[i + 2]; }
      pnmOut = Buffer.concat([Buffer.from(`P6\n${up.w} ${up.h}\n255\n`, 'ascii'), c]);
    }
    await fsp.writeFile(path.join(tmp, rot), pnmOut);
    const q = Math.min(98, Math.max(90, (jpegQuality(src) || 90) + 2));
    const e = await slotted(1, () => run('mozcjpeg', ['-quality', String(q), '-baseline', '-optimize', '-outfile', enc, rot], tmp));
    if (e.code !== 0) return null;
    const encB = await fsp.readFile(path.join(tmp, enc));
    const je = jpegSegments(encB);
    if (!je) return null;
    // Keep the original image's metadata segments (minus its JFIF), with orientation reset.
    const keep = exifUpright(j.segs.filter((x) => (x.marker >= 0xe1 && x.marker <= 0xef) || x.marker === 0xfe), o);
    const tables = je.segs.filter((x) => !(x.marker >= 0xe0 && x.marker <= 0xef) && x.marker !== 0xfe);
    out.push(Buffer.concat([Buffer.from([0xff, 0xd8]), ...keep.map((x) => x.buf), ...tables.map((x) => x.buf), je.rest]));
    for (const f of [inF, pnm, rot, enc]) await fsp.rm(path.join(tmp, f), { force: true });
  }
  return out;
}
function extractApp14(buf) {
  const j = jpegSegments(buf);
  return j ? j.segs.filter((s) => segIs(s, 0xee, 'Adobe')) : [];
}
function spliceApp14(jpgBuf, app14) {
  if (!app14 || !app14.length) return jpgBuf;
  const j = jpegSegments(jpgBuf);
  if (!j || j.segs.some((s) => segIs(s, 0xee, 'Adobe'))) return jpgBuf;
  let at = 0;
  while (at < j.segs.length && j.segs[at].marker >= 0xe0 && j.segs[at].marker <= 0xef) at++;
  const segs = j.segs.slice();
  segs.splice(at, 0, ...app14);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...segs.map((s) => s.buf), j.rest]);
}
function extractPngMeta(segs) {
  if (!segs || !segs.length) return null;
  const exifSeg = segs.find((s) => segIs(s, 0xe1, 'Exif\0'));
  const xmpSeg = segs.find((s) => segIs(s, 0xe1, 'http://ns.adobe.com/xap/1.0/\0'));
  const exifTiff = exifSeg && exifSeg.buf.length > 18 ? exifSeg.buf.subarray(10) : null;
  const xmp = xmpSeg && xmpSeg.buf.length > 33 ? xmpSeg.buf.subarray(33) : null;
  return exifTiff || xmp ? { exifTiff, xmp } : null;
}
/** Android Ultra HDR keeps the gain map's byte length in the main XMP (GContainer). */
function fixContainerLengths(segs, secondaries) {
  return segs.map((s) => {
    if (!segIs(s, 0xe1, 'http://ns.adobe.com/xap/1.0/\0') || !/Item:Length/.test(s.buf.toString('latin1'))) return s;
    let n = 0;
    const body = s.buf.subarray(4).toString('latin1').replace(/<rdf:li[^>]*?\/>|<rdf:li[^>]*?>[\s\S]*?<\/rdf:li>/g, (li) => {
      if (!/Item:Semantic=["'](GainMap|Depth|Confidence)["']|<Item:Semantic>\s*(GainMap|Depth|Confidence)\s*<\/Item:Semantic>/.test(li)) return li;
      const sec = secondaries[n++];
      if (!sec) return li;
      return li
        .replace(/(Item:Length=["'])\d+(["'])/, `$1${sec.length}$2`)
        .replace(/(<Item:Length>)\s*\d+\s*(<\/Item:Length>)/, `$1${sec.length}$2`);
    });
    const b = Buffer.from(body, 'latin1');
    if (b.length + 2 > 0xffff) return s;
    const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(b.length + 2, 2);
    return { marker: 0xe1, buf: Buffer.concat([h, b]) };
  });
}

const APP_VERSION = (() => { try { return require('../package.json').version; } catch { return '1.0.2'; } })();
/** Insert (or replace) a PixelPress COM marker so later runs can recognise optimized files. */
function addComment(buf, text) {
  const j = jpegSegments(buf);
  if (!j) return buf;
  const segs = j.segs.filter((x) => !(x.marker === 0xfe && x.buf.toString('latin1', 4, 14) === 'PixelPress'));
  const body = Buffer.from(text, 'latin1');
  const h = Buffer.from([0xff, 0xfe, 0, 0]); h.writeUInt16BE(body.length + 2, 2);
  let at = 0; while (at < segs.length && segs[at].marker >= 0xe0 && segs[at].marker <= 0xef) at++;
  segs.splice(at, 0, { marker: 0xfe, buf: Buffer.concat([h, body]) });
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...segs.map((x) => x.buf), j.rest]);
}
/** Who already optimized this JPEG? Returns 'PixelPress', 'JPEGmini' or null. */
function optimizedBy(buf) {
  return walkJpegHeader(buf, (m, i, len) => {
    if (m !== 0xfe) return undefined;
    const t = buf.toString('latin1', i + 4, i + 2 + len);
    if (t.startsWith('PixelPress')) return 'PixelPress';
    if (/Optimized by JPEGmini/i.test(t)) return 'JPEGmini';
  }) || null;
}

/** Everything a JPEG result needs before it is scored or saved: original EXIF/XMP/IPTC/ICC,
 *  and the HDR gain map / MPF images when the original still has them. */
function finalizeJpeg(ctx, out) {
  let b = transplantJpegMetadata(ctx.metaSegs || [], out);
  const j = jpegSegments(b);
  if (j && j.segs.some((x) => segIs(x, 0xe2, 'MPF\0'))) { // never ship a dangling MPF index
    b = Buffer.concat([Buffer.from([0xff, 0xd8]), ...j.segs.filter((x) => !segIs(x, 0xe2, 'MPF\0')).map((x) => x.buf), j.rest]);
  }
  b = addComment(b, `PixelPress ${APP_VERSION} t=${ctx.gates ? ctx.gates.target : ''}`);
  if (ctx.mpf && !ctx.mpf.invalid) b = attachMpf(b, ctx.mpf);
  if (ctx.trailer) b = Buffer.concat([b, ctx.trailer]); // offsets inside it count from the file end
  return b;
}

function pngMetaSegments(buf) {
  const zlib = require('zlib');
  const out = [];
  if (!buf || buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return out;
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    if (i + 12 + len > buf.length) break;
    const type = buf.toString('latin1', i + 4, i + 8), d = buf.subarray(i + 8, i + 8 + len);
    if (type === 'IEND') break;
    try {
      if (type === 'eXIf' && len > 8) {
        const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), d]);
        if (body.length + 2 <= 0xffff && !out.some((x) => segIs(x, 0xe1, 'Exif\0'))) {
          const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(body.length + 2, 2); out.push({ marker: 0xe1, buf: Buffer.concat([h, body]) });
        }
      } else if ((type === 'zTXt' || type === 'tEXt' || type === 'iTXt') && /^Raw profile type (exif|APP1)\0/.test(d.toString('latin1', 0, 26))) {
        // ImageMagick/GIMP: "\nexif\n   <len>\n<hex>"
        const z = d.indexOf(0);
        let txt = '';
        if (z >= 0) {
          if (type === 'zTXt' && z + 2 <= d.length) txt = zlib.inflateSync(d.subarray(z + 2)).toString('latin1');
          else if (type === 'tEXt') txt = d.subarray(z + 1).toString('latin1');
          else if (type === 'iTXt' && z + 3 <= d.length) {
            const langEnd = d.indexOf(0, z + 3);
            const p = langEnd >= 0 ? d.indexOf(0, langEnd + 1) : -1;
            if (p >= 0) txt = (d[z + 1] ? zlib.inflateSync(d.subarray(p + 1)) : d.subarray(p + 1)).toString('latin1');
          }
        }
        const lines = txt.split('\n').filter(Boolean);
        let raw = Buffer.from(lines.slice(2).join('').replace(/\s+/g, ''), 'hex');
        if (raw.length && raw.toString('latin1', 0, 6) !== 'Exif\0\0') raw = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), raw]);
        if (raw.length > 6 && raw.length + 2 <= 0xffff && !out.some((x) => x.marker === 0xe1 && x.buf.toString('latin1', 4, 8) === 'Exif')) {
          const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(raw.length + 2, 2); out.push({ marker: 0xe1, buf: Buffer.concat([h, raw]) });
        }
      } else if (type === 'iTXt' && d.toString('latin1', 0, 18) === 'XML:com.adobe.xmp\0') {
        const comp = d[18], langEnd = d.indexOf(0, 20), p = langEnd >= 0 ? d.indexOf(0, langEnd + 1) : -1;
        if (p >= 0) {
          const xmp = comp ? zlib.inflateSync(d.subarray(p + 1)) : d.subarray(p + 1);
          const body = Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), xmp]);
          if (body.length + 2 <= 0xffff) { const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(body.length + 2, 2); out.push({ marker: 0xe1, buf: Buffer.concat([h, body]) }); }
        }
      } else if (type === 'iCCP') {
        const z = d.indexOf(0);
        if (z >= 0 && z + 2 <= d.length) out.push(...iccSegments(zlib.inflateSync(d.subarray(z + 2))));
      }
    } catch {}
    i += 12 + len;
  }
  return out;
}

// ---------------------------------------------------------------- auto-rotate
/** Parse binary PPM (P6) / PGM (P5). */
function readPnm(buf) {
  let i = 0; const tok = [];
  while (tok.length < 4 && i < buf.length) {
    while (i < buf.length && /\s/.test(String.fromCharCode(buf[i]))) i++;
    if (i < buf.length && buf[i] === 0x23) { while (i < buf.length && buf[i] !== 0x0a) i++; continue; }
    let t = ''; while (i < buf.length && !/\s/.test(String.fromCharCode(buf[i]))) t += String.fromCharCode(buf[i++]);
    if (t) tok.push(t);
  }
  i++;
  if (tok.length < 4 || (tok[0] !== 'P6' && tok[0] !== 'P5') || +tok[3] !== 255) throw new Error('unsupported PNM');
  return { w: +tok[1], h: +tok[2], c: tok[0] === 'P6' ? 3 : 1, data: buf.subarray(i) };
}
/** Apply an EXIF orientation (2-8) to raw pixels. Returns RGBA, exact (no resampling). */
/** Same transform as orientPixels, but keeps the source layout (1 or 3 bytes per pixel). */
function orientRaw(img, o) {
  const { w: W, h: H, c, data } = img;
  if (!(o > 1 && o <= 8)) return { w: W, h: H, c, data };
  const swap = o >= 5;
  const w2 = swap ? H : W, h2 = swap ? W : H;
  const out = Buffer.allocUnsafe(w2 * h2 * c);
  const [x0, y0, dxx, dyx, dxy, dyy] = { 2: [W - 1, 0, -1, 0, 0, 1], 3: [W - 1, H - 1, -1, 0, 0, -1], 4: [0, H - 1, 1, 0, 0, -1], 5: [0, 0, 0, 1, 1, 0],
    6: [0, H - 1, 0, -1, 1, 0], 7: [W - 1, H - 1, 0, -1, -1, 0], 8: [W - 1, 0, 0, 1, -1, 0] }[o];
  if (o === 4) { // rows in reverse order: whole-row copies
    for (let y2 = 0; y2 < h2; y2++) data.copy(out, y2 * w2 * c, (H - 1 - y2) * W * c, (H - y2) * W * c);
    return { w: w2, h: h2, c, data: out };
  }
  const step = (dyx * W + dxx) * c;
  for (let y2 = 0, di = 0; y2 < h2; y2++) {
    let si = ((y0 + y2 * dyy) * W + (x0 + y2 * dxy)) * c;
    if (c === 3) for (let x2 = 0; x2 < w2; x2++, si += step, di += 3) { out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2]; }
    else for (let x2 = 0; x2 < w2; x2++, si += step, di++) out[di] = data[si];
  }
  return { w: w2, h: h2, c, data: out };
}
function orientPixels(img, o) {
  const { w: W, h: H, c, data } = img;
  const swap = o >= 5;
  const w2 = swap ? H : W, h2 = swap ? W : H;
  const out = Buffer.allocUnsafe(w2 * h2 * 4);
  // Source position of output pixel (x2, y2) is linear in x2 and y2: start + x2*dx + y2*dy.
  const T = { 2: [W - 1, 0, -1, 0, 0, 1], 3: [W - 1, H - 1, -1, 0, 0, -1], 4: [0, H - 1, 1, 0, 0, -1], 5: [0, 0, 0, 1, 1, 0],
    6: [0, H - 1, 0, -1, 1, 0], 7: [W - 1, H - 1, 0, -1, -1, 0], 8: [W - 1, 0, 0, 1, -1, 0] }[o] || [0, 0, 1, 0, 0, 1];
  const [x0, y0, dxx, dyx, dxy, dyy] = T; // x = x0 + x2*dxx + y2*dxy ; y = y0 + x2*dyx + y2*dyy
  const step = (dyx * W + dxx) * c;
  for (let y2 = 0, di = 0; y2 < h2; y2++) {
    let si = ((y0 + y2 * dyy) * W + (x0 + y2 * dxy)) * c;
    if (c === 3) for (let x2 = 0; x2 < w2; x2++, si += step, di += 4) { out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2]; out[di + 3] = 255; }
    else for (let x2 = 0; x2 < w2; x2++, si += step, di += 4) { out[di] = out[di + 1] = out[di + 2] = data[si]; out[di + 3] = 255; }
  }
  return { w: w2, h: h2, rgba: out };
}
/** Copy of the EXIF segments with Orientation = 1 and (for 90-degree turns) pixel dimensions swapped. */
function exifUpright(segs, o) {
  return segs.map((s) => {
    if (segIs(s, 0xe1, 'http://ns.adobe.com/xap/1.0/\0')) {
      // XMP may carry its own orientation; set it to 1 too (same length, so no size change).
      const x = s.buf.toString('latin1').replace(/(tiff:Orientation\s*=\s*["'])[1-8](["'])/g, '$11$2').replace(/(<tiff:Orientation>)[1-8](<\/tiff:Orientation>)/g, '$11$2');
      return { marker: s.marker, buf: Buffer.from(x, 'latin1') };
    }
    if (!segIs(s, 0xe1, 'Exif\0')) return s;
    const b = Buffer.from(s.buf); const t = 10;
    try {
      const ord = b.toString('latin1', t, t + 2);
      if (ord !== 'II' && ord !== 'MM') return s;
      const le = ord === 'II';
      const r16 = (p) => (le ? b.readUInt16LE(p) : b.readUInt16BE(p)), r32 = (p) => (le ? b.readUInt32LE(p) : b.readUInt32BE(p));
      const w16 = (p, v) => (le ? b.writeUInt16LE(v, p) : b.writeUInt16BE(v, p)), w32 = (p, v) => (le ? b.writeUInt32LE(v, p) : b.writeUInt32BE(v, p));
      const walk = (ifd, cb) => {
        if (t + ifd < t || t + ifd + 2 > b.length) return;
        const n = r16(t + ifd);
        for (let k = 0; k < n; k++) {
          const e = t + ifd + 2 + k * 12;
          if (e + 12 > b.length) break;
          cb(e);
        }
      };
      let exifIfd = 0;
      const ifd0 = r32(t + 4);
      walk(ifd0, (e) => {
        const tag = r16(e);
        if (tag === 0x0112) { if (r16(e + 2) === 4) w32(e + 8, 1); else w16(e + 8, 1); }
        if (tag === 0x8769) exifIfd = r32(e + 8);
      });
      // Drop the embedded EXIF thumbnail (IFD1): it is stored in the old orientation, and with the
      // tag now 1, Windows Explorer and other viewers would show it sideways or mirrored.
      try {
        const nextPtr = t + ifd0 + 2 + r16(t + ifd0) * 12;
        if (nextPtr + 4 <= b.length) w32(nextPtr, 0);
      } catch {}
      if (exifIfd && o >= 5) {
        try {
          let pw = null, ph = null;
          walk(exifIfd, (e) => { if (r16(e) === 0xa002) pw = e; if (r16(e) === 0xa003) ph = e; });
          if (pw && ph) {
            const get = (e) => (r16(e + 2) === 3 ? r16(e + 8) : r32(e + 8));
            const put = (e, v) => (r16(e + 2) === 3 ? w16(e + 8, v) : w32(e + 8, v));
            const a = get(pw), c = get(ph); put(pw, c); put(ph, a);
          }
        } catch {}
      }
    } catch { return s; }
    return { marker: s.marker, buf: b };
  });
}

function pngHasChunkBeforeIdat(buf, target) {
  if (!buf || buf.length < 26 || buf.readUInt32BE(0) !== 0x89504e47) return false;
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    if (i + 12 + len > buf.length) break;
    const type = buf.toString('latin1', i + 4, i + 8);
    if (type === target) return true;
    if (type === 'IDAT' || type === 'IEND') break;
    i += 12 + len;
  }
  return false;
}
function pngHasAlpha(buf) {
  if (!buf || buf.length < 26 || buf.readUInt32BE(0) !== 0x89504e47) return false;
  const ct = buf[25];
  if (ct === 4 || ct === 6) return true;
  return pngHasChunkBeforeIdat(buf, 'tRNS');
}
const pngHasIcc = (buf) => pngHasChunkBeforeIdat(buf, 'iCCP');

/** Decode with Chromium (nativeImage) and write a binary PPM for MozJPEG,
 *  whose old cjpeg build only reads PPM/BMP/Targa. */
async function writePPM(srcInTmp, ppmPath) {
  const img = nativeImage.createFromPath(srcInTmp);
  if (img.isEmpty()) throw new Error('decode failed');
  const { width, height } = img.getSize();
  const bgra = img.toBitmap();
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`, 'ascii');
  const rgb = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0, j = 0; i < bgra.length; i += 4, j += 3) {
    rgb[j] = bgra[i + 2]; rgb[j + 1] = bgra[i + 1]; rgb[j + 2] = bgra[i];
  }
  await fsp.writeFile(ppmPath, Buffer.concat([header, rgb]));
}

// ---------------------------------------------------------------- CPU budget
// Every heavy process (encoder or scorer request) holds slots from one global pool,
// so batch workers x encoders x scorer threads never oversubscribe the CPU.
const SLOTS = { limit: Math.max(1, IS_CLI ? os.cpus().length : os.cpus().length - 1), used: 0, q: [] };
function acquire(n = 1) {
  n = Math.min(n, SLOTS.limit);
  return new Promise((res) => {
    const tryGo = () => { if (SLOTS.used + n <= SLOTS.limit) { SLOTS.used += n; res(); return true; } return false; };
    if (!tryGo()) SLOTS.q.push(tryGo);
  });
}
function release(n = 1) {
  SLOTS.used -= Math.min(n, SLOTS.limit);
  while (SLOTS.q.length && SLOTS.q[0]()) SLOTS.q.shift();
}
async function slotted(n, fn) { await acquire(n); try { return await fn(); } finally { release(n); } }

// ---------------------------------------------------------------- memory budget
// The quality checker holds float copies of the photo: roughly 100 MB per megapixel
// below 16 MP and ~95 MB/MP in its low-memory mode above that, plus encoder buffers.
// Batch workers wait for budget, so several 24-48 MP photos never run at once on a small machine.
const MEM = { limit: Math.max(1.5e9, os.totalmem() * 0.5), used: 0, q: [] };
function memAcquire(bytes) {
  bytes = Math.min(bytes, MEM.limit);
  return new Promise((res) => {
    const go = () => { if (MEM.used === 0 || MEM.used + bytes <= MEM.limit) { MEM.used += bytes; res(bytes); return true; } return false; };
    if (!go()) MEM.q.push(go);
  });
}
function memRelease(bytes) { MEM.used -= bytes; while (MEM.q.length && MEM.q[0]()) MEM.q.shift(); }
/** Pixel dimensions from the file header (JPEG SOF, PNG IHDR, HEIF ispe). */
/** Chroma subsampling of a JPEG: '444', '422', '420', 'gray' or 'other'. */
function jpegComponents(buf) {
  return walkJpegHeader(buf, (m, i, len) => (isSof(m) && len >= 8 ? buf[i + 9] : undefined)) || 0;
}
/** Arithmetic-coded, lossless or 12-bit JPEGs: Jpegli can't read them; decode with djpeg first. */
function jpegNeedsDecode(buf) {
  return walkJpegHeader(buf, (m, i, len) => (isSof(m) && len >= 3 ? !(m === 0xc0 || m === 0xc1 || m === 0xc2) || buf[i + 4] !== 8 : undefined)) || false;
}
function jpegSampling(buf) {
  return walkJpegHeader(buf, (m, i, len) => {
    if (!isSof(m) || len < 8) return undefined;
    const n = buf[i + 9];
    if (n === 1) return 'gray';
    if (n !== 3 || len < 17) return 'other';
    const y = buf[i + 11], rest = [buf[i + 14], buf[i + 17]];
    if (rest.some((v) => v !== 0x11)) return 'other';
    return y === 0x11 ? '444' : y === 0x21 ? '422' : y === 0x22 ? '420' : 'other';
  }) || 'other';
}
function imageDims(buf) {
  try {
    if (!buf || buf.length < 4) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      return walkJpegHeader(buf, (m, i, len) => (isSof(m) && len >= 7 ? { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) } : undefined)) || null;
    } else if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    } else {
      const k = buf.indexOf('ispe');
      if (k > 0 && k + 16 <= buf.length) return { w: buf.readUInt32BE(k + 8), h: buf.readUInt32BE(k + 12) };
    }
  } catch {}
  return null;
}
function memEstimate(dims, speed) {
  const mp = dims ? (dims.w * dims.h) / 1e6 : 12;
  // Instant runs no quality checker: measured peaks are ~10 MB/MP (Jpegli) and, for rotated
  // photos, ~15 MB/MP of pixel buffers here. 30 MB/MP leaves room; the old 150 MB/MP figure
  // let only two 24 MP photos run at once on a 16 GB machine.
  if (speed === 'instant') return Math.round(mp * 30e6 + 150e6);
  // ppscore: ~95 MB/MP (low-memory, 1 worker) up to ~140 MB/MP with 3 workers; + encoders.
  return Math.round(mp * (mp > 16 && os.totalmem() < 15.5e9 ? 105 : 150) * 1e6 + 200e6);
}

// ---------------------------------------------------------------- quality presets
// target: SSIMULACRA2 score. baMax: Butteraugli max-norm limit (final validation).
// grainMin: 10th-percentile fraction of fine grain/texture energy kept in noisy tiles.
function qualityGates(opts) {
  const t = opts.target;
  return {
    target: t,
    baMax: opts.baMax != null ? opts.baMax : +(1.4 + Math.max(0, 90 - t) * 0.1).toFixed(2),
    grainMin: opts.grainMin != null ? opts.grainMin : +(0.92 - Math.max(0, 90 - t) * 0.022).toFixed(3),
  };
}
const SPEED = {
  // Instant: one Jpegli encode at the measured setting for the target (d 1.6 at Auto), no scoring.
  instant:  { probes: 0, probesOther: 0, tol: 0, butteraugli: false, oneShot: true },
  fast:     { probes: 3, probesOther: 0, tol: 2.0, butteraugli: false },
  balanced: { probes: 4, probesOther: 3, tol: 1.2, butteraugli: true },
  max:      { probes: 7, probesOther: 7, tol: 0.4, butteraugli: true },
};

// ---------------------------------------------------------------- scorer
// One ppscore process per image: decodes the original once, keeps its SSIMULACRA2
// reference data in memory, and scores each candidate path written to stdin.
class Scorer {
  constructor(tmp, refName) {
    this.tmp = tmp; this.refName = refName; this.queue = []; this.buf = ''; this.dead = false; this.proc = null;
    this.native = fs.existsSync(exe('ppscore')) || !!(BINMAP && BINMAP.ppscore);
    this.threads = 3;
    this.bigRam = os.totalmem() >= 15.5e9;
  }
  // Started lazily: photos that need no scoring never spawn a checker.
  start() {
    if (this.proc || !this.native) return this.ready || Promise.resolve();
    // >= 16 GB RAM: 3 workers even for 24-48 MP photos (the memory budget limits concurrency);
    // smaller machines let ppscore pick its low-memory single-worker mode above 16 MP.
    this.proc = spawn(exe('ppscore'), this.bigRam ? [this.refName, '--threads', '3'] : [this.refName], { cwd: this.tmp, windowsHide: true });
    CHILDREN.add(this.proc);
    const untrack = () => CHILDREN.delete(this.proc);
    this.proc.on('close', untrack);
    this.proc.on('error', untrack);
    this.exited = new Promise((res) => this.proc.on('close', res));
    this.ready = new Promise((res, rej) => { this.queue.push({ res: (l) => {
      const m = /^READY (\d+) (\d+)/.exec(l);
      if (!m) return rej(new Error('quality checker: ' + l));
      this.threads = this.bigRam || (+m[1] * +m[2]) / 1e6 <= 16 ? 3 : 1; // matches ppscore's worker count
      res();
    }, rej }); });
    this.ready.catch(() => {}); // surfaced through score(); never an unhandled rejection
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
        const w = this.queue.shift(); if (w) w.res(line);
      }
    });
    // Always drain stderr so warnings from libjxl/libpng/lcms can never fill the OS pipe buffer and deadlock.
    this.errTail = '';
    if (this.proc.stderr) {
      this.proc.stderr.on('data', (d) => { this.errTail = (this.errTail + d).slice(-2048); });
    }
    this.proc.stdin.on('error', () => {});
    const fail = (e) => { this.dead = true; while (this.queue.length) this.queue.shift().rej(e); };
    this.proc.on('error', fail);
    this.proc.on('close', () => fail(new Error('quality checker exited')));
    return this.ready;
  }
  async score(file, withBa = false, timeoutMs = 10 * 60 * 1000) {
    if (!this.native) return this.scoreCli(file);
    await this.start();
    const t0 = Date.now();
    // ppscore runs 3 blur threads; Butteraugli adds more work. Reserve slots accordingly.
    const line = await slotted(this.threads, () => new Promise((res, rej) => {
      if (this.dead) return rej(new Error('quality checker not running'));
      const entry = { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } };
      const timer = setTimeout(() => {
        try { this.proc.kill(); } catch {}
        entry.rej(new Error('quality checker timed out'));
      }, timeoutMs);
      this.queue.push(entry);
      this.proc.stdin.write((withBa ? 'BA ' : '') + file + '\n');
    }));
    const p = PROFILE[withBa ? 'score+ba' : 'score'] || (PROFILE[withBa ? 'score+ba' : 'score'] = { n: 0, ms: 0 }); p.n++; p.ms += Date.now() - t0;
    const m = line.split(/\s+/);
    if (m[0] !== 'OK') throw new Error('quality check failed: ' + line);
    return { s2: +m[1], ba: +m[2], ba3: +m[3], grain: +m[4], grainLow: +m[5] };
  }
  async scoreCli(file) { // fallback when ppscore is unavailable
    const s = await slotted(1, () => run('ssimulacra2', [this.refName || 'in', file], this.tmp));
    const m = /(-?\d+(?:\.\d+)?)\s*$/.exec(s.out.trim());
    if (s.code !== 0 || !m) throw new Error('quality check failed');
    return { s2: parseFloat(m[1]), ba: -1, ba3: -1, grain: 1, grainLow: 0 };
  }
  // Resolves once the checker has exited, so its temp files can be deleted safely.
  async close() {
    if (!this.proc) return;
    try { if (!this.dead) { this.proc.stdin.write('quit\n'); this.proc.stdin.end(); } } catch {}
    const t = setTimeout(() => { try { this.proc.kill(); } catch {} }, 5000);
    await this.exited; clearTimeout(t);
  }
}

// ---------------------------------------------------------------- encoders
// Each lossy encoder exposes a quality knob k where higher k = higher quality,
// a predicted starting point for a SSIMULACRA2 target, and its local slope
// (score points per knob unit) used by the secant search.
/** Jpegli progressive packing level (-p 0/1/2): 'auto' uses faster -p 1 in Instant and smallest -p 2 otherwise. */
function jpegliProgLevel(opts) {
  if (opts && opts.progressive === false) return '0';
  const p = opts ? opts.progressiveLevel : undefined;
  if (p === 0 || p === '0' || p === 'fastest') return '0';
  if (p === 1 || p === '1' || p === 'faster') return '1';
  if (p === 2 || p === '2' || p === 'smallest') return '2';
  return opts && opts.speed === 'instant' ? '1' : '2';
}

const ENCODERS = {
  jpegli: {
    label: 'Jpegli', ext: '.jpg', family: 'jpg', alpha: false,
    range: [-6.0, -0.2], step: 0.03, slope: 6.0, // k = -distance
    predict: (t) => -Math.min(5, Math.max(0.25, 0.72 * Math.exp((90 - t) * 0.08))), // ~1.6 at 80, measured median on iPhone/camera JPEGs
    show: (k) => `d ${(-k).toFixed(2)}`,
    encode: (ctx, k, out) => {
      const a = [ctx.inName, out, '-d', (-k).toFixed(3), '-p', jpegliProgLevel(ctx.opts)];
      if (ctx.opts.chroma444) a.push('--chroma_subsampling=444');
      return run('cjpegli', a, ctx.tmp);
    },
  },
  mozjpeg: {
    label: 'MozJPEG', ext: '.jpg', family: 'jpg', alpha: false,
    range: [30, 99], step: 1, int: true, slope: 0.8,
    predict: (t) => Math.round(Math.min(97, Math.max(40, 92 - (90 - t) * 0.9))), // ~83 at 80
    show: (k) => `q ${k}`,
    // JPEG sources are read directly by cjpeg (same libjpeg-turbo decode the scorer uses as
    // its reference). If this cjpeg build can't read JPEG, fall back to a Chromium (libjpeg-turbo)
    // decode to PPM. HEIC: exact pixels from the HEIC decoder. EXIF/ICC are transplanted after.
    prepare: async (ctx) => {
      if (ctx.ppm || ctx.isJpeg) return;
      if (!fs.existsSync(path.join(ctx.tmp, 'src.ppm'))) await writePPM(path.join(ctx.tmp, ctx.inName), path.join(ctx.tmp, 'src.ppm'));
      ctx.ppm = 'src.ppm';
    },
    encode: (ctx, k, out) => {
      const a = ['-quality', String(k), '-optimize'];
      if (ctx.opts.progressive && jpegliProgLevel(ctx.opts) !== '0') a.push('-progressive');
      if (ctx.opts.chroma444 || ctx.src444) a.push('-sample', '1x1');
      const go = (input) => run('mozcjpeg', [...a, '-outfile', out, input], ctx.tmp);
      if (ctx.isJpeg && !ctx.ppm) {
        return go(ctx.inName).then(async (r) => {
          if (r.code === 0 && fs.existsSync(path.join(ctx.tmp, out))) return r;
          await writePPM(path.join(ctx.tmp, ctx.inName), path.join(ctx.tmp, 'src.ppm'));
          ctx.ppm = 'src.ppm';
          return go(ctx.ppm);
        });
      }
      return go(ctx.ppm);
    },
  },
  webp: {
    label: 'WebP', ext: '.webp', family: 'webp', alpha: true,
    range: [30, 100], step: 1, int: true, slope: 0.6,
    predict: (t) => Math.round(Math.min(98, Math.max(40, 90 - (90 - t) * 1.3))),
    show: (k) => `q ${k}`,
    encode: (ctx, k, out) => run('cwebp', ['-q', String(k), '-m', '6', '-sharp_yuv', '-mt', '-metadata', 'all', '-quiet', ctx.inName, '-o', out], ctx.tmp),
    decode: (ctx, file, png) => run('dwebp', [file, '-o', png], ctx.tmp),
  },
  avif: {
    label: 'AVIF', ext: '.avif', family: 'avif', alpha: true,
    range: [20, 99], step: 1, int: true, slope: 0.5,
    predict: (t) => Math.round(Math.min(97, Math.max(30, 86 - (90 - t) * 1.5))),
    show: (k) => `q ${k}`,
    encode: (ctx, k, out) => run('avifenc', ['-q', String(k), '-s', String(ctx.opts.avifSpeed), '-j', 'all', ...(ctx.exifFile ? ['--exif', ctx.exifFile] : []), ctx.inName, out], ctx.tmp),
    decode: (ctx, file, png) => run('avifdec', [file, png], ctx.tmp),
  },
  jxl: {
    label: 'JPEG XL', ext: '.jxl', family: 'jxl', alpha: true,
    range: [-6.0, -0.2], step: 0.03, slope: 8.0,
    predict: (t) => -Math.min(5, Math.max(0.25, 0.75 * Math.exp((90 - t) * 0.1))),
    show: (k) => `d ${(-k).toFixed(2)}`,
    encode: (ctx, k, out) => run('cjxl', [ctx.inName, out, '-d', (-k).toFixed(3), '-e', '7', '--lossless_jpeg=0', '--quiet'], ctx.tmp),
    decode: (ctx, file, png) => run('djxl', [file, png, '--quiet'], ctx.tmp),
  },
};

// Lossless candidates (score = 100 by construction)
const LOSSLESS = {
  png: { label: 'PNG (oxipng)', ext: '.png', family: 'png', forPng: true,
    encode: (ctx, out) => {
      const raw = ctx.opts.oxipngLevel != null && Number.isFinite(+ctx.opts.oxipngLevel) ? +ctx.opts.oxipngLevel : 2;
      return run('oxipng', ['-o', String(Math.min(6, Math.max(0, Math.round(raw)))), '--strip', 'safe', '--alpha', '-q', '--out', out, ctx.inName], ctx.tmp);
    } },
  jxl: { label: 'JPEG XL lossless', ext: '.jxl', family: 'jxl', forPng: true, forJpeg: true,
    // For JPEG input cjxl does bit-exact, reversible JPEG recompression by default.
    encode: (ctx, out) => run('cjxl', ctx.isJpeg ? [ctx.inName, out, '--quiet'] : [ctx.inName, out, '-d', '0', '-e', '7', '--quiet'], ctx.tmp) },
  webp: { label: 'WebP lossless', ext: '.webp', family: 'webp', forPng: true,
    encode: (ctx, out) => run('cwebp', ['-lossless', '-z', '9', '-mt', '-metadata', 'all', '-quiet', ctx.inName, '-o', out], ctx.tmp) },
};

const COMPAT_RANK = { jpg: 0, png: 0, webp: 1, avif: 2, jxl: 3 };

async function scoreCandidate(ctx, enc, file, withBa = false) {
  let cmp = file;
  if (enc.decode) {
    cmp = file + '.png';
    const d = await slotted(1, () => enc.decode(ctx, file, cmp));
    if (d.code !== 0) throw new Error(`${enc.label}: could not decode output for scoring`);
  }
  return ctx.scorer.score(cmp, withBa);
}

/** Secant search on the quality knob: smallest output meeting the SSIMULACRA2 target
 *  and the grain-retention floor, with early termination. */
// ---------------------------------------------------------------- crop proxy
// Searching on the whole photo is slow (a 24 MP score takes seconds). A mosaic of 16 crops spread
// evenly over the frame predicts the full-image SSIMULACRA2 score closely: measured on 30 of the
// user's iPhone photos at d 1.6, proxy - full = +0.86 on average, sd 0.54, worst 1.1 after the offset.
// So the search runs on the mosaic (target raised by the offset) and the full photo is encoded
// once at the setting found; Fast/Balanced still verify that full result.
const PROXY = { gx: 4, gy: 4, tile: 384, bias: 0.9, minMP: 8 };
async function buildProxy(ctx) {
  const d = ctx.dims;
  if (!d || (d.w * d.h) / 1e6 < PROXY.minMP || ctx.opts.proxy === false || !(ctx.isJpeg || ctx.isHeic || ctx.rotated)) return null;
  let pnm = ctx.ppm;
  if (!pnm) {
    const r = await slotted(1, () => run('djpeg', ['-outfile', 'dec.pnm', ctx.inName], ctx.tmp));
    if (r.code !== 0) return null;
    pnm = 'dec.pnm';
  }
  const img = readPnm(await fsp.readFile(path.join(ctx.tmp, pnm)));
  if (pnm === 'dec.pnm') await fsp.rm(path.join(ctx.tmp, pnm), { force: true });
  const { w: W, h: H, c, data } = img, T = PROXY.tile;
  const gx = W >= H ? PROXY.gx : PROXY.gy, gy = W >= H ? PROXY.gy : PROXY.gx;
  if (W < gx * T || H < gy * T) return null;
  const mw = gx * T, mh = gy * T;
  const out = Buffer.allocUnsafe(mw * mh * c);
  for (let j = 0; j < gy; j++) {
    const y0 = Math.max(0, Math.min(H - T, Math.round(((j + 0.5) * H) / gy - T / 2)));
    for (let i = 0; i < gx; i++) {
      const x0 = Math.max(0, Math.min(W - T, Math.round(((i + 0.5) * W) / gx - T / 2)));
      for (let y = 0; y < T; y++) data.copy(out, ((j * T + y) * mw + i * T) * c, ((y0 + y) * W + x0) * c, ((y0 + y) * W + x0 + T) * c);
    }
  }
  const rgba = Buffer.allocUnsafe(mw * mh * 4);
  if (c === 1) for (let q = 0, o = 0; q < out.length; q++, o += 4) { rgba[o] = rgba[o + 1] = rgba[o + 2] = out[q]; rgba[o + 3] = 255; }
  else for (let q = 0, o = 0; q < out.length; q += 3, o += 4) { rgba[o] = out[q]; rgba[o + 1] = out[q + 1]; rgba[o + 2] = out[q + 2]; rgba[o + 3] = 255; }
  const iccSeg = (ctx.metaSegs || []).filter((x) => segIs(x, 0xe2, 'ICC_PROFILE'));
  const icc = iccSeg.length ? Buffer.concat(iccSeg.slice().sort((a, b) => a.buf[16] - b.buf[16]).map((x) => x.buf.subarray(18))) : null;
  await fsp.writeFile(path.join(ctx.tmp, 'px.png'), heic.encodePNG(mw, mh, rgba, false, icc, 0, c === 1));
  await fsp.writeFile(path.join(ctx.tmp, 'px.ppm'), Buffer.concat([Buffer.from(`${c === 1 ? 'P5' : 'P6'}\n${mw} ${mh}\n255\n`, 'ascii'), out]));
  const pctx = { ...ctx, inName: 'px.png', ppm: 'px.ppm', isJpeg: false, mpf: null, metaSegs: iccSeg, prefix: 'px_', bestSize: undefined,
    gates: { ...ctx.gates, target: ctx.gates.target + PROXY.bias }, scorer: new Scorer(ctx.tmp, 'px.png') };
  pctx.scorer.refName = 'px.png';
  return pctx;
}

/** Encode the full photo once at setting k (no scoring). */
async function encodeFull(ctx, key, k, onStage, tag = '') {
  const enc = ENCODERS[key];
  if (enc.prepare) await enc.prepare(ctx);
  const out = `${key}_f${tag}${enc.ext}`;
  onStage(`${enc.label} ${enc.show(k)}`);
  const r = await slotted(1, () => enc.encode(ctx, k, out));
  if (r.code !== 0 || !fs.existsSync(path.join(ctx.tmp, out))) throw new Error(`${enc.label}: ${tail(r)}`);
  if (enc.family === 'jpg') await fsp.writeFile(path.join(ctx.tmp, out), finalizeJpeg(ctx, await fsp.readFile(path.join(ctx.tmp, out))));
  return { key, label: enc.label, ext: enc.ext, family: enc.family, file: out, size: (await fsp.stat(path.join(ctx.tmp, out))).size,
           score: null, setting: enc.show(k), k, belowTarget: false, probes: 1, unverified: true };
}
/** Full-photo check of a crop-chosen candidate (one scorer call, with Butteraugli when the mode
 *  uses it). If it falls short, raise the setting by the measured gap and check again (twice max). */
async function verifyFull(ctx, c, onStage) {
  const enc = ENCODERS[c.key], g = ctx.gates, withBa = !!ctx.speed.butteraugli;
  for (let attempt = 0; attempt < 3; attempt++) {
    onStage(`Checking ${c.label} ${c.setting}`);
    const q = await scoreCandidate(ctx, enc, c.file, withBa);
    c.score = q.s2; c.grain = q.grain; if (withBa) { c.ba = q.ba; c.ba3 = q.ba3; }
    const baOk = !withBa || q.ba < 0 || q.ba <= g.baMax;
    if (q.s2 >= g.target && q.grain >= g.grainMin && baOk) {
      c.unverified = false;
      // Passed by a wide margin: the crops were too careful for this photo. One step down,
      // aimed just above the target; keep it only if it also passes everything.
      const over = q.s2 - (g.target + ctx.speed.tol / 2);
      if (attempt === 0 && q.s2 - g.target > ctx.speed.tol && q.grain >= g.grainMin + 0.03) {
        const kd = enc.int ? Math.round(c.k - Math.max(1, over / enc.slope)) : +(c.k - over / enc.slope).toFixed(3);
        if (kd !== c.k && kd >= enc.range[0]) {
          try {
            const n = await encodeFull(ctx, c.key, kd, onStage, 'd');
            onStage(`Checking ${c.label} ${n.setting}`);
            const q2 = await scoreCandidate(ctx, enc, n.file, withBa);
            if (q2.s2 >= g.target && q2.grain >= g.grainMin && (!withBa || q2.ba < 0 || q2.ba <= g.baMax) && n.size < c.size) {
              Object.assign(c, { file: n.file, size: n.size, k: kd, setting: n.setting, score: q2.s2, grain: q2.grain, probes: c.probes + 1 });
              if (withBa) { c.ba = q2.ba; c.ba3 = q2.ba3; }
            }
          } catch (e) { /* keep the checked result */ }
        }
      }
      return true;
    }
    if (attempt === 2) return false;
    const gap = Math.max(0.6, g.target + 0.6 - q.s2) + (q.grain < g.grainMin || !baOk ? 1.5 : 0);
    const k2 = Math.min(enc.range[1], enc.int ? Math.round(c.k + Math.max(1, gap / enc.slope)) : +(c.k + gap / enc.slope).toFixed(3));
    if (k2 === c.k) return false;
    const n = await encodeFull(ctx, c.key, k2, onStage, `${attempt + 1}`);
    Object.assign(c, { file: n.file, size: n.size, k: k2, setting: n.setting, probes: c.probes + 1 });
  }
  return false;
}

// ---------------------------------------------------------------- screenshots / graphics
/** Camera maker from EXIF IFD0 (tag 0x010F), or null. */
function exifMake(segs) {
  const s = (segs || []).find((x) => segIs(x, 0xe1, 'Exif\0'));
  if (!s) return null;
  try {
    const b = s.buf, t = 10, le = b.toString('latin1', t, t + 2) === 'II';
    const r16 = (p) => (le ? b.readUInt16LE(p) : b.readUInt16BE(p)), r32 = (p) => (le ? b.readUInt32LE(p) : b.readUInt32BE(p));
    const ifd = r32(t + 4), n = r16(t + ifd);
    for (let k = 0; k < n; k++) {
      const e = t + ifd + 2 + k * 12;
      if (r16(e) !== 0x010f) continue;
      const cnt = r32(e + 4), at = cnt > 4 ? t + r32(e + 8) : e + 8;
      return b.toString('latin1', at, at + cnt).replace(/\0.*$/, '').trim() || null;
    }
  } catch {}
  return null;
}
/** Screenshot / graphic test for JPEGs without a camera maker in EXIF (photos with one are never
 *  flagged). Text and interface edges show JPEG artifacts much sooner than photo detail. */
async function looksLikeGraphic(ctx) {
  const pre = ctx.graphicPnm;
  ctx.graphicPnm = null;
  const cleanup = () => (pre ? fsp.rm(path.join(ctx.tmp, pre), { force: true }).catch(() => {}) : Promise.resolve());
  if ((!ctx.wasJpeg && !ctx.isJpeg) || exifMake(ctx.metaSegs)) { await cleanup(); return false; }
  let pnm = pre;
  if (!pnm || !fs.existsSync(path.join(ctx.tmp, pnm))) {
    if (!ctx.isJpeg) return false;
    const r = await slotted(1, () => run('djpeg', ['-scale', '1/4', '-pnm', '-outfile', 'g.pnm', ctx.inName], ctx.tmp));
    if (r.code !== 0) return false;
    pnm = 'g.pnm';
  }
  let img;
  try { img = readPnm(await fsp.readFile(path.join(ctx.tmp, pnm))); }
  finally { await fsp.rm(path.join(ctx.tmp, pnm), { force: true }).catch(() => {}); }
  const { w, h, c, data } = img;
  const n = w * h;
  if (n < 64) return false;
  // Share of pixels in the 8 most common exact colours: interfaces and text sit on large areas of
  // one exact colour, photos never do (noise, gradients). Measured at this 1/4 scale: photos
  // (112 originals + 40 downscaled EXIF-less copies) at most 0.22, screenshots at least 0.67.
  const counts = new Map();
  for (let i = 0; i < n; i++) {
    const o = i * c, key = c === 1 ? data[o] : (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const top = [...counts.values()].sort((x, y) => y - x).slice(0, 8).reduce((x, y) => x + y, 0) / n;
  if (top < 0.45) return false;
  // The 5,000-photo reference run flagged 4.7 % of photos without camera data: pictures with a
  // large clipped sky, studio background or black area. Those still contain tens of thousands of
  // distinct colours (median 31,775 at this scale); screenshots have a few thousand at most
  // (495-3,805 measured). Black-and-white photos have at most 256 by nature, so for them only a
  // very flat picture (85 % in 8 tones, e.g. a text page) counts.
  if (counts.size > 8000) return false;
  let gray = c === 1;
  if (!gray) { gray = true; for (const k of counts.keys()) { if (((k >> 16) & 255) !== ((k >> 8) & 255) || ((k >> 8) & 255) !== (k & 255)) { gray = false; break; } } }
  return gray ? top >= 0.85 : true;
}

async function searchEncoder(ctx, key, onStage, maxProbes, startK = null) {
  const enc = ENCODERS[key];
  const g = ctx.gates, sp = ctx.speed;
  if (enc.prepare) await enc.prepare(ctx);
  let n = 0;
  const probes = [];
  const clamp = (k) => Math.min(enc.range[1], Math.max(enc.range[0], enc.int ? Math.round(k) : +k.toFixed(3)));
  const tryK = async (k) => {
    const out = `${ctx.prefix || ''}${key}_${n++}${enc.ext}`;
    onStage(`${enc.label} ${enc.show(k)}${ctx.prefix ? ' (crops)' : ''}`);
    const r = await slotted(1, () => enc.encode(ctx, k, out));
    if (r.code !== 0 || !fs.existsSync(path.join(ctx.tmp, out))) throw new Error(`${enc.label}: ${tail(r)}`);
    if (enc.family === 'jpg') {
      const op = path.join(ctx.tmp, out);
      await fsp.writeFile(op, finalizeJpeg(ctx, await fsp.readFile(op)));
    }
    const q = await scoreCandidate(ctx, enc, out);
    const size = (await fsp.stat(path.join(ctx.tmp, out))).size;
    const pass = q.s2 >= g.target && q.grain >= g.grainMin;
    const p = { k, file: out, size, pass, ...q };
    probes.push(p);
    return p;
  };
  const aim = g.target + sp.tol / 2;
  let k = clamp(startK != null ? startK : enc.predict(g.target));
  for (let i = 0; i < maxProbes; i++) {
    if (probes.some((p) => Math.abs(p.k - k) < enc.step * 0.5)) break;
    const p = await tryK(k);
    const best = probes.filter((x) => x.pass).sort((a, b) => a.size - b.size)[0];
    if (best) ctx.bestSize = Math.min(ctx.bestSize || Infinity, best.size);
    // Early termination: passing and within tolerance of the target.
    if (best && best.s2 - g.target <= sp.tol && best.grain >= g.grainMin) break;
    // A failing probe that is already larger than the best result so far can't win.
    if (!p.pass && ctx.bestSize && p.size >= ctx.bestSize && key !== ctx.primary) break;
    // Bracket: highest failing k (lo) and lowest passing k (hi).
    const fails = probes.filter((x) => !x.pass), passes = probes.filter((x) => x.pass);
    const lo = fails.length ? Math.max(...fails.map((x) => x.k)) : null;
    const hi = passes.length ? Math.min(...passes.map((x) => x.k)) : null;
    let next;
    const s2pts = probes.filter((x) => x.s2 > -50).sort((a, b) => a.k - b.k);
    if (s2pts.length >= 2) {
      // Secant on the two probes closest to the aim score.
      const two = s2pts.slice().sort((a, b) => Math.abs(a.s2 - aim) - Math.abs(b.s2 - aim)).slice(0, 2);
      const slope = (two[1].s2 - two[0].s2) / (two[1].k - two[0].k || 1e-9);
      next = slope > 0.01 ? two[0].k + (aim - two[0].s2) / slope : null;
    }
    if (next == null || !isFinite(next)) next = p.k + (aim - p.s2) / enc.slope;
    // Grain failure with a passing score: need more quality than the score suggests.
    if (p.s2 >= g.target && p.grain < g.grainMin) next = Math.max(next, p.k + enc.step * 4 * (enc.int ? 1 : 3));
    // Stay strictly inside the bracket.
    if (lo != null && next <= lo) next = hi != null ? (lo + hi) / 2 : lo + enc.step * (enc.int ? 1 : 3);
    if (hi != null && next >= hi) next = lo != null ? (lo + hi) / 2 : hi - enc.step * (enc.int ? 1 : 3);
    k = clamp(next);
    if (lo != null && hi != null && hi - lo <= enc.step * 1.5) break;
  }
  const passes = probes.filter((x) => x.pass).sort((a, b) => a.size - b.size);
  const best = passes[0] || probes.slice().sort((a, b) => b.s2 - a.s2)[0];
  return { key, label: enc.label, ext: enc.ext, family: enc.family, file: best.file, size: best.size,
           score: best.s2, grain: best.grain, setting: enc.show(best.k), k: best.k, belowTarget: !best.pass, probes: probes.length };
}

function pickWinner(candidates, opts) {
  const passing = candidates.filter((c) => !c.belowTarget && !c.rejected);
  const pool = (passing.length ? passing : candidates.filter((c) => !c.rejected)).slice().sort((a, b) => a.size - b.size);
  let winner = pool[0] || null;
  if (winner) {
    // Prefer the most compatible format unless a newer one saves >= compatMargin %.
    const margin = 1 - opts.compatMargin / 100;
    const smallest = winner;
    for (const c of pool) {
      if (COMPAT_RANK[c.family] < COMPAT_RANK[winner.family] && smallest.size > c.size * margin) winner = c;
    }
  }
  return winner;
}

/** Copy the source into a fresh temp folder and run every allowed encoder. */
async function buildCandidates(file, opts, onStage) {
  const src = file.path;
  let head = await fsp.readFile(src);
  // Real format from the file's first bytes (a PNG named .jpg, a JPEG named .png, ...).
  const kind = sniff(head);
  if (!kind) throw new Error(head.length ? 'Not a supported image (unknown or damaged file)' : 'Empty file');
  const isHeic = kind === 'heic', isJpeg = kind === 'jpeg';
  const rawExt = path.extname(src), lowExt = rawExt.toLowerCase();
  const ext = isJpeg ? (/^\.(jpe?g|jfif)$/.test(lowExt) ? rawExt : '.jpg')
    : isHeic ? (HEIC_EXT.has(lowExt) ? rawExt : '.heic')
    : (lowExt === '.png' ? rawExt : '.png');
  const tmp = await mkWorkDir();
  try { return await buildCandidatesIn(file, opts, onStage, { src, head, isHeic, isJpeg, ext, tmp }); }
  catch (e) { await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); throw e; } // never leave temp files behind
}
function sniff(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8) {
    if (b[2] === 0xff) return 'jpeg';
    const k = b.indexOf(0xff, 2);
    if (k > 2 && k < 64 && k + 1 < b.length) {
      const m = b[k + 1];
      if (m === 0xff || m === 0xdb || m === 0xdd || m === 0xfe || (m >= 0xe0 && m <= 0xef) || (m >= 0xc0 && m <= 0xc2)) return 'jpeg';
    }
  }
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47) return 'png';
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(b.toString('latin1', 8, 12))) return 'heic';
  return null;
}
const JPEGTRAN_ORIENT = {
  2: ['-flip', 'horizontal'],
  3: ['-rotate', '180'],
  4: ['-flip', 'vertical'],
  5: ['-transpose'],
  6: ['-rotate', '90'],
  7: ['-transverse'],
  8: ['-rotate', '270'],
};
let jpegtranHasRevert = true; // MozJPEG jpegtran needs -revert to skip slow progressive crushing on temp files

async function buildCandidatesIn(file, opts, onStage, { src, head, isHeic, isJpeg, ext, tmp }) {
  const ctx = { tmp, inName: 'in' + (isJpeg ? '.jpg' : '.png'), isJpeg, wasJpeg: isJpeg, isHeic, opts };
  ctx.gates = qualityGates(opts);
  ctx.speed = SPEED[opts.speed] || SPEED.balanced;
  if (isJpeg) {
    // Refuse damaged JPEGs instead of re-encoding the decoder's grey fill into a new file.
    if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) throw new Error('Not a valid JPEG file');
    ctx.metaSegs = metaSegmentsFromJpeg(head) || [];
    const needGraphic = opts.detectGraphics !== false && !exifMake(ctx.metaSegs);
    // Full read of the compressed data (1/8 scale, or 1/4 PNM when an EXIF-less JPEG also needs
    // the screenshot/graphic check, merging two djpeg passes into one): damaged data would be
    // re-encoded as the decoder's guess - keep the original instead.
    await fsp.writeFile(path.join(tmp, ctx.inName), head); // the work copy; nothing else is written for this check
    ctx.copied = true;
    const chkArgs = needGraphic ? ['-scale', '1/4', '-pnm', '-outfile', 'g.pnm', ctx.inName] : ['-scale', '1/8', '-outfile', NULDEV, ctx.inName];
    onStage('Checking file');
    const chk = await slotted(1, () => run('djpeg', chkArgs, tmp));
    const state = jpegCheckResult(chk);
    if (state === 'truncated') throw new Error('JPEG is truncated or damaged (no end marker) - skipped to avoid saving a broken image');
    if (state === 'damaged') throw new Error('JPEG data is damaged - original left untouched (re-saving would bake in the damage)');
    ctx.quirk = state === 'quirk'; // readable, but written in a non-standard way: decode with the reference decoder
    if (needGraphic && fs.existsSync(path.join(tmp, 'g.pnm'))) ctx.graphicPnm = 'g.pnm';
    if (jpegComponents(head) === 4) {
      const e = new Error('CMYK JPEG (print file) - converting to RGB would change its colours; only a lossless repack is attempted');
      e.keepLossless = true; throw e;
    }
  }
  if (isHeic) {
    onStage('Decoding HEIC');
    const h = await heic.heicToPng(head);
    await fsp.writeFile(path.join(tmp, ctx.inName), h.png);
    await fsp.writeFile(path.join(tmp, 'src.ppm'), h.ppm);
    ctx.metaSegs = [...(h.exifSeg ? [{ marker: 0xe1, buf: h.exifSeg }] : []), ...(h.icc ? iccSegments(h.icc) : [])];
    if (h.exifTiff) {
      const exifData = h.exifSeg ? h.exifSeg.subarray(4) : Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), h.exifTiff]);
      await fsp.writeFile(path.join(tmp, 'exif.bin'), exifData);
      ctx.exifFile = 'exif.bin';
    }
    head = h.png;
    ctx.dims = { w: h.width, h: h.height };
  } else {
    if (!ctx.copied) await fsp.copyFile(src, path.join(tmp, ctx.inName));
    if (!isJpeg) ctx.metaSegs = pngMetaSegments(head);
    if (isJpeg) ctx.mpf = extractMpf(head); // HDR gain map / secondary images, if intact
    if (isJpeg) {
      ctx.trailer = jpegTrailer(head, ctx.mpf);
      if (ctx.trailer) (ctx.notes = ctx.notes || []).push('Extra data stored after the image (motion photo, camera extras) kept unchanged');
    }
    if (ctx.mpf && ctx.mpf.invalid) (ctx.notes = ctx.notes || []).push('The HDR layer (gain map) in this file was already damaged or cut off - not carried over');
    ctx.dims = imageDims(head);
    ctx.src444 = isJpeg && jpegSampling(head) === '444';
    // Auto-rotate: make the pixels upright and set EXIF orientation to 1, so every viewer
    // shows the photo correctly. Skipped when an intact HDR gain map would end up misaligned.
    const o = isJpeg ? jpegOrientation(head) : 1;
    const hasGain = !!(ctx.mpf && !ctx.mpf.invalid);
    if (o > 1 && o <= 8 && opts.autoRotate !== false) {
      onStage('Rotating upright');
      // Photos with an HDR gain map: rotate the gain map too, or leave everything as it was.
      const rotSec = hasGain ? await rotateSecondaries(ctx.mpf, o, tmp).catch(() => null) : null;
      if (!hasGain || rotSec) {
        let rotatedFast = false;
        const app14 = isJpeg ? extractApp14(head) : [];
        // Fast path: lossless DCT-domain rotation via jpegtran -perfect (avoids full decode + 72 MB PNG encode).
        if (isJpeg && !ctx.quirk && !jpegNeedsDecode(head) && JPEGTRAN_ORIENT[o]) {
          const rotPath = path.join(tmp, 'rot.jpg');
          const runJt = (withRev) => slotted(1, () => run('jpegtran', [...(withRev ? ['-revert'] : []), '-perfect', '-copy', 'icc', ...JPEGTRAN_ORIENT[o], '-outfile', 'rot.jpg', ctx.inName], tmp));
          let jr = await runJt(jpegtranHasRevert);
          if (jr.code !== 0 && jpegtranHasRevert && /revert|usage/i.test(jr.err)) {
            jpegtranHasRevert = false;
            jr = await runJt(false);
          }
          if (jr.code === 0 && fs.existsSync(rotPath)) {
            try {
              const fd = await fsp.open(rotPath, 'r');
              let rotHead;
              try { const b = Buffer.alloc(65536); const { bytesRead } = await fd.read(b, 0, b.length, 0); rotHead = b.subarray(0, bytesRead); }
              finally { await fd.close(); }
              const rd = imageDims(rotHead);
              const expW = ctx.dims ? (o >= 5 ? ctx.dims.h : ctx.dims.w) : null;
              const expH = ctx.dims ? (o >= 5 ? ctx.dims.w : ctx.dims.h) : null;
              if (rd && (!ctx.dims || (rd.w === expW && rd.h === expH))) {
                ctx.inName = 'rot.jpg'; ctx.rotated = o; ctx.dims = rd;
                ctx.metaSegs = exifUpright(ctx.metaSegs, o);
                if (rotSec) { ctx.mpf.secondaries = rotSec; ctx.metaSegs = fixContainerLengths(ctx.metaSegs, rotSec); }
                const needNonJpgMeta = !!(opts.formats && (opts.formats.webp || opts.formats.avif || opts.formats.jxl));
                if (app14.length || needNonJpgMeta) {
                  let rotBuf = await fsp.readFile(rotPath);
                  if (app14.length) rotBuf = spliceApp14(rotBuf, app14);
                  if (needNonJpgMeta && ctx.metaSegs.length) rotBuf = transplantJpegMetadata(ctx.metaSegs, rotBuf);
                  await fsp.writeFile(rotPath, rotBuf);
                }
                rotatedFast = true;
              }
            } catch {}
          }
          if (!rotatedFast) await fsp.rm(rotPath, { force: true }).catch(() => {});
        }
        if (!rotatedFast) {
          const d = await slotted(1, () => run('djpeg', ['-outfile', 'raw.pnm', ctx.inName], tmp));
          if ((d.code === 0 || jpegCheckResult(d) === 'quirk') && fs.existsSync(path.join(tmp, 'raw.pnm'))) {
            try {
              const up = orientRaw(readPnm(await fsp.readFile(path.join(tmp, 'raw.pnm'))), o);
              const iccSeg = (ctx.metaSegs || []).filter((x) => segIs(x, 0xe2, 'ICC_PROFILE'));
              const icc = iccSeg.length ? Buffer.concat(iccSeg.slice().sort((a, b) => a.buf[16] - b.buf[16]).map((x) => x.buf.subarray(18))) : null;
              ctx.metaSegs = exifUpright(ctx.metaSegs, o);
              if (rotSec) { ctx.mpf.secondaries = rotSec; ctx.metaSegs = fixContainerLengths(ctx.metaSegs, rotSec); }
              const pmeta = extractPngMeta(ctx.metaSegs);
              await fsp.writeFile(path.join(tmp, 'in.png'), heic.encodePNGraw(up.w, up.h, up.c, up.data, icc, 0, pmeta));
              if (pmeta && pmeta.exifTiff) {
                await fsp.writeFile(path.join(tmp, 'exif.bin'), Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), pmeta.exifTiff]));
                ctx.exifFile = 'exif.bin';
              }
              // MozJPEG and the crop check read a PPM; Instant (Jpegli only) does not need it.
              const needPpm = !ctx.speed.oneShot || opts.instantCheck === true;
              if (needPpm) await fsp.writeFile(path.join(tmp, 'src.ppm'), Buffer.concat([Buffer.from(`${up.c === 1 ? 'P5' : 'P6'}\n${up.w} ${up.h}\n255\n`, 'ascii'), up.data]));
              await fsp.rm(path.join(tmp, 'raw.pnm'), { force: true });
              ctx.inName = 'in.png'; ctx.isJpeg = false; ctx.ppm = needPpm ? 'src.ppm' : null; ctx.rotated = o; ctx.dims = { w: up.w, h: up.h };
            } catch (e) { /* unsupported (e.g. CMYK): keep the orientation tag */ }
          }
        }
      }
    }
  }
  if (ctx.isJpeg && (jpegNeedsDecode(head) || ctx.quirk)) {
    const d = await slotted(1, () => run('djpeg', ['-outfile', 'dec.pnm', ctx.inName], tmp));
    if (d.code !== 0 && jpegCheckResult(d) !== 'quirk') throw new Error('Could not decode this JPEG variant');
    const raw = readPnm(await fsp.readFile(path.join(tmp, 'dec.pnm')));
    const iccSeg = (ctx.metaSegs || []).filter((x) => segIs(x, 0xe2, 'ICC_PROFILE'));
    const icc = iccSeg.length ? Buffer.concat(iccSeg.slice().sort((a, b) => a.buf[16] - b.buf[16]).map((x) => x.buf.subarray(18))) : null;
    const pmeta = extractPngMeta(ctx.metaSegs);
    await fsp.writeFile(path.join(tmp, 'in.png'), heic.encodePNGraw(raw.w, raw.h, raw.c, raw.data, icc, 0, pmeta));
    if (pmeta && pmeta.exifTiff && !ctx.exifFile) {
      await fsp.writeFile(path.join(tmp, 'exif.bin'), Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), pmeta.exifTiff]));
      ctx.exifFile = 'exif.bin';
    }
    await fsp.rename(path.join(tmp, 'dec.pnm'), path.join(tmp, 'src.ppm'));
    ctx.inName = 'in.png'; ctx.isJpeg = false; ctx.ppm = 'src.ppm';
  }
  // Quality metrics can't judge tiny images (thin strips, icons): use the fixed standard setting.
  if (ctx.dims && Math.min(ctx.dims.w, ctx.dims.h) < 64 && !ctx.speed.oneShot) ctx.speed = { ...SPEED.instant };
  const alpha = !isJpeg && pngHasAlpha(head);
  // PNG with an embedded colour profile: Chromium's decode may colour-convert, so skip MozJPEG.
  const mozOk = isJpeg || isHeic || !pngHasIcc(head);
  const fmts = opts.formats;
  const candidates = [];
  const errors = [];
  const errors0 = errors;
  ctx.scorer = new Scorer(tmp, ctx.inName);
  ctx.scorer.refName = ctx.inName;
  let pctx = null;
  // Screenshots and graphics: stricter quality (High preset) and full colour detail for text.
  if (opts.detectGraphics !== false && await looksLikeGraphic(ctx).catch(() => false)) {
    ctx.graphic = true;
    ctx.gates = qualityGates({ ...opts, target: Math.max(opts.target, 88) });
    ctx.opts = { ...ctx.opts, chroma444: true };
    errors0.push('Screenshot or graphic detected - stricter quality and full colour detail used');
  }
  try {
    for (const [key, L] of Object.entries(LOSSLESS)) {
      if (isHeic) break; // a lossless copy of a decoded HEIC is always far larger
      const allowed = key === 'png' ? !isJpeg : (key === 'jxl' ? fmts.jxl : fmts.webp);
      if (!allowed) continue;
      if (isJpeg ? !L.forJpeg : !L.forPng) continue;
      if (opts.mode === 'smart' && (opts.speed === 'fast' || opts.speed === 'instant') && key !== 'png') continue;
      onStage(L.label);
      const out = `ll_${key}${L.ext}`;
      const r = await slotted(1, () => L.encode(ctx, out));
      if (r.code === 0 && fs.existsSync(path.join(tmp, out))) {
        candidates.push({ key: 'll_' + key, label: L.label, ext: L.ext, family: L.family, file: out,
                          size: (await fsp.stat(path.join(tmp, out))).size, score: 100, setting: 'lossless', lossless: true });
      } else errors.push(`${L.label}: ${tail(r)}`);
    }

    const lossyAllowed = opts.mode === 'smart' && (isJpeg || isHeic || opts.pngLossy);
    if (lossyAllowed) {
      let keys = Object.keys(ENCODERS).filter((k) => fmts[k] && (!alpha || ENCODERS[k].alpha));
      if (!mozOk && keys.includes('mozjpeg')) { errors.push('MozJPEG: skipped (PNG has a colour profile)'); keys = keys.filter((k) => k !== 'mozjpeg'); }
      ctx.primary = keys.includes('jpegli') ? 'jpegli' : keys[0];
      // Crop mosaic only when one of the two opt-in features asks for it (both are off by default).
      const wantProxy = (ctx.speed.oneShot && opts.instantCheck === true) || (!ctx.speed.oneShot && opts.cropSearch === true && opts.speed !== 'max');
      pctx = wantProxy ? await buildProxy(ctx).catch(() => null) : null;
      if (pctx) { pctx.primary = ctx.primary; pctx.speed = ctx.speed; }
      if (opts.speed === 'fast' || opts.speed === 'instant') keys = keys.filter((k) => k === ctx.primary);
      if (ctx.speed.oneShot && ctx.primary) {
        // JPEGmini-style: a single encode, no quality checks.
        const enc = ENCODERS[ctx.primary];
        if (enc.prepare) await enc.prepare(ctx);
        let k = enc.predict(ctx.gates.target);
        // Safety check: try the standard setting on a mosaic of crops first; if this photo needs
        // more quality (grain, night shots), step the setting until the crops pass.
        if (pctx && opts.instantCheck === true) {
          try {
            pctx.speed = { ...ctx.speed, tol: 1.0 };
            const pr = await searchEncoder(pctx, ctx.primary, onStage, 3);
            // Only ever raise quality, and at most to the High preset's setting.
            const cap = enc.predict(Math.min(95, ctx.gates.target + 5));
            if (pr.k > k) { k = Math.min(pr.k, cap); ctx.adjusted = true; }
          } catch (e) { /* check not possible: use the standard setting */ }
        }
        const out = `${ctx.primary}_0${enc.ext}`;
        onStage(`${enc.label} ${enc.show(k)}`);
        const r = await slotted(1, () => enc.encode(ctx, k, out));
        if (r.code !== 0 || !fs.existsSync(path.join(tmp, out))) throw new Error(`${enc.label}: ${tail(r)}`);
        if (enc.family === 'jpg') await fsp.writeFile(path.join(tmp, out), finalizeJpeg(ctx, await fsp.readFile(path.join(tmp, out))));
        candidates.push({ key: ctx.primary, label: enc.label, ext: enc.ext, family: enc.family, file: out,
          size: (await fsp.stat(path.join(tmp, out))).size, score: null, setting: enc.show(k) + (ctx.adjusted ? ' (raised for this photo)' : ''), k, belowTarget: false, probes: 1 });
        keys = [];
      }
      // Primary encoder first (sets the size to beat), the rest in parallel after it.
      const useProxy = pctx && opts.speed !== 'max' && opts.cropSearch === true; // measured: ~20-25 % faster, 1-2 % larger files - off by default
      const runKey = async (k) => {
        try {
          const n = k === ctx.primary ? ctx.speed.probes : ctx.speed.probesOther || ctx.speed.probes;
          if (useProxy) {
            // Crops choose the setting; the full photo is encoded once, unscored. Only the
            // winner gets a full-size check below (verifyFull), so the slow scorer runs ~once.
            try {
              const pr = await searchEncoder(pctx, k, onStage, n);
              if (!pr.belowTarget) { candidates.push(await encodeFull(ctx, k, pr.k, onStage)); return; }
            } catch (e) { /* fall through to the full search */ }
          }
          candidates.push(await searchEncoder(ctx, k, onStage, n));
        } catch (e) { errors.push(String(e.message || e)); }
      };
      if (ctx.primary && keys.includes(ctx.primary)) await runKey(ctx.primary);
      await Promise.all(keys.filter((k) => k !== ctx.primary).map(runKey));
    }
    candidates.sort((a, b) => a.size - b.size);
    let winner = pickWinner(candidates, opts);
    // Crop-based candidates: check the pick on the full photo; fix it up or fall back if it misses.
    for (let guard = 0; winner && winner.unverified && guard < candidates.length + 2; guard++) {
      const ok = await verifyFull(ctx, winner, onStage);
      if (!ok) {
        winner.rejected = true;
        errors.push(`${winner.label}: crop estimate missed on the full photo - searched again`);
        try { const c = await searchEncoder(ctx, winner.key, onStage, ctx.speed.probes); candidates.push(c); } catch (e) { errors.push(String(e.message || e)); }
      }
      // If the check raised its size, another encoder may now be smaller: re-pick (and check that one).
      winner = pickWinner(candidates.filter((c) => !c.rejected), opts);
    }

    // Final validation of the pick with Butteraugli (the slow metric runs once per image).
    if (winner && !winner.lossless && ctx.speed.butteraugli && winner.ba == null) {
      for (let attempt = 0; attempt < 3 && winner; attempt++) {
        if (winner.lossless || winner.ba != null) break;
        onStage(`Validating ${winner.label}`);
        const enc = ENCODERS[winner.key];
        if (!enc) break;
        let q;
        try { q = await scoreCandidate(ctx, enc, winner.file, true); } catch { break; }
        winner.ba = q.ba; winner.ba3 = q.ba3;
        if (q.ba < 0 || q.ba <= ctx.gates.baMax) break;
        winner.rejected = true;
        errors.push(`${winner.label} ${winner.setting}: Butteraugli ${q.ba.toFixed(2)} > ${ctx.gates.baMax} - rejected`);
        const rejectedThis = winner;
        // Next best candidate, or step this encoder up one notch.
        winner = pickWinner(candidates, opts);
        if (!winner || winner.rejected) {
          if (attempt >= 2) { winner = null; break; }
          const e2 = ENCODERS[rejectedThis.key];
          if (!e2) { winner = null; break; }
          const rawK2 = Math.min(e2.range[1], rejectedThis.k + (e2.int ? 3 : 0.25 * Math.abs(rejectedThis.k)));
          const k2 = e2.int ? Math.round(rawK2) : +rawK2.toFixed(3);
          if (k2 === rejectedThis.k) { winner = null; break; }
          const out = `${rejectedThis.key}_v${attempt}${e2.ext}`;
          const r = await slotted(1, () => e2.encode(ctx, k2, out));
          if (r.code !== 0 || !fs.existsSync(path.join(tmp, out))) { winner = null; break; }
          if (e2.family === 'jpg') await fsp.writeFile(path.join(tmp, out), finalizeJpeg(ctx, await fsp.readFile(path.join(tmp, out))));
          const q2 = await scoreCandidate(ctx, e2, out);
          const pass2 = q2.s2 >= ctx.gates.target && q2.grain >= ctx.gates.grainMin;
          const c2 = { key: rejectedThis.key, label: e2.label, ext: e2.ext, family: e2.family, file: out, size: (await fsp.stat(path.join(tmp, out))).size,
                       score: q2.s2, grain: q2.grain, setting: e2.show(k2), k: k2, belowTarget: !pass2, probes: 1 };
          candidates.push(c2); winner = c2;
        }
      }
    }
    candidates.sort((a, b) => a.size - b.size);
    if (ctx.notes) errors.push(...ctx.notes);
    return { ctx, tmp, ext, candidates: candidates.filter((c) => !c.rejected), errors, winner };
  } finally {
    await ctx.scorer.close();
    if (pctx) await pctx.scorer.close();
  }
}

const summarize = (cands) => cands.map((c) => ({ key: c.key, label: c.label, size: c.size, score: c.score, grain: c.grain, ba: c.ba, setting: c.setting, ext: c.ext, belowTarget: !!c.belowTarget, lossless: !!c.lossless, probes: c.probes }));

async function destinationFor(src, outExt, opts, outRoot) {
  const stem = path.basename(src, path.extname(src));
  if (opts.outputMode === 'overwrite') {
    let dest = path.join(path.dirname(src), stem + outExt);
    if (dest.toLowerCase() !== src.toLowerCase()) dest = await uniquePath(dest);
    return dest;
  }
  const dir = opts.outputMode === 'folder' && outRoot ? outRoot : path.join(path.dirname(src), 'compressed');
  await fsp.mkdir(dir, { recursive: true });
  return uniquePath(path.join(dir, stem + outExt));
}

// ---------------------------------------------------------------- source quality
// Estimated IJG quality of a JPEG's luminance table (Apple and camera tables land close to it).
const STD_LUMA = [16,11,10,16,24,40,51,61,12,12,14,19,26,58,60,55,14,13,16,24,40,57,69,56,14,17,22,29,51,87,80,62,18,22,37,56,68,109,103,77,24,35,55,64,81,104,113,92,49,64,78,87,103,121,120,101,72,92,95,98,112,100,103,99];
const STD_SUM = STD_LUMA.reduce((a, b) => a + b, 0);
const ZZ15 = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4]; // first 15 zig-zag positions
const STD_LO = ZZ15.reduce((a, i) => a + STD_LUMA[i], 0);
function jpegQuality(buf) {
  try {
    const r = walkJpegHeader(buf, (m, i, len) => {
      if (m !== 0xdb) return undefined;
      let q = i + 4; const end = i + 2 + len;
      while (q < end) {
        const prec = buf[q] >> 4, id = buf[q] & 15; q++;
        const sz = prec ? 128 : 64;
        if (q + sz > end) break;
        let sum = 0;
        for (let k = 0; k < 64; k++) sum += prec ? buf.readUInt16BE(q + 2 * k) : buf[q + k];
        const base = q;
        q += sz;
        if (id === 0) {
          // Whole table and its low-frequency corner (first 15 zig-zag entries, which decide what
          // is visible). Camera tables differ from the standard shape, so trust the better of the two.
          const tq = (sc) => (sc <= 100 ? (200 - sc) / 2 : 5000 / sc);
          let lo = 0;
          for (let k = 0; k < 15; k++) lo += prec ? buf.readUInt16BE(base + 2 * k) : buf[base + k];
          return Math.round(Math.max(tq((sum / STD_SUM) * 100), tq((lo / STD_LO) * 100)));
        }
      }
      return undefined;
    });
    return r != null ? r : null;
  } catch {}
  return null;
}

// ---------------------------------------------------------------- safe output
const sha256File = (f) => new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });

/** The new file must decode completely before it may replace anything. */
async function verifyOutput(file, expect) {
  const st = await fsp.stat(file);
  if (!st.size) throw new Error('output check failed: empty file');
  if (st.size < 2) throw new Error('output check failed: incomplete file');
  if (!/\.jpe?g$/i.test(file)) return;
  const n = Math.min(st.size, 256 * 1024);
  const head = Buffer.alloc(n);
  const fd = await fsp.open(file, 'r');
  let bytesRead = 0;
  try { ({ bytesRead } = await fd.read(head, 0, n, 0)); } finally { await fd.close(); }
  const slice = head.subarray(0, bytesRead);
  if (bytesRead < 2 || slice[0] !== 0xff || slice[1] !== 0xd8) throw new Error('output check failed: incomplete JPEG');
  const d = imageDims(slice);
  if (expect && d && (d.w !== expect.w || d.h !== expect.h)) throw new Error(`output check failed: size ${d.w}x${d.h}, expected ${expect.w}x${expect.h}`);
  const dir = path.dirname(file);
  // 1/8 scale with -fast still reads and decodes every block of the file (truncation and bad data are caught)
  // while skipping slow upsampling/IDCT maths, and nothing is written to disk.
  const r = await slotted(1, () => run('djpeg', ['-fast', '-scale', '1/8', '-outfile', NULDEV, path.basename(file)], dir));
  if (r.code !== 0 || /corrupt|premature|warning|invalid|bogus/i.test(r.err)) throw new Error('output check failed: ' + tail(r));
}

/** Exact Unix ms -> Windows FILETIME (100 ns intervals since 1601-01-01) without float64 precision loss. */
function msToFiletime(ms) {
  const wholeMs = Math.floor(ms);
  const sub100ns = Math.round((ms - wholeMs) * 10000);
  return (BigInt(wholeMs) + 11644473600000n) * 10000n + BigInt(sub100ns);
}

/** Preserve mtime/atime and (on Windows, via ppdate.exe) CreationTime when opts.keepDates is set. */
const DATE_BATCH_MAX_ARGS = 80; // 40 files (2 args each)
const DATE_BATCH_MAX_CHARS = 24000; // safely under Windows 32,767-char CreateProcessW limit
async function applyDates(dest, srcStat, opts, standalone = false) {
  if (!opts || !opts.keepDates || !srcStat) return;
  try { await fsp.utimes(dest, srcStat.atime, srcStat.mtime); } catch {}
  // Windows "date created": Node cannot set it, the bundled ppdate.exe can.
  if ((process.platform === 'win32' || (BINMAP && BINMAP.ppdate)) && srcStat.birthtimeMs > 0) {
    const ft = msToFiletime(srcStat.birthtimeMs).toString();
    const abs = path.resolve(dest);
    if (!standalone && dateQueue) {
      const pairChars = ft.length + abs.length + 6;
      if (dateQueue.length && (dateQueue.length >= DATE_BATCH_MAX_ARGS || dateQueueChars + pairChars > DATE_BATCH_MAX_CHARS)) {
        await flushDates();
      }
      if (dateQueue) {
        dateQueue.push(ft, abs);
        dateQueueChars += pairChars;
        if (dateQueue.length >= DATE_BATCH_MAX_ARGS || dateQueueChars >= DATE_BATCH_MAX_CHARS) await flushDates();
      } else {
        await run('ppdate', [ft, abs], path.dirname(abs), 15000, true).catch(() => {});
      }
    } else {
      await run('ppdate', [ft, abs], path.dirname(abs), 15000, true).catch(() => {});
    }
  }
}
/** During a batch the creation dates are set up to 40 files (and <=24 KB args) per ppdate call
 *  instead of one call each (starting a program per photo cost about 7 % of the batch time on Windows). */
let dateQueue = null;
let dateQueueChars = 0;
async function flushDates() {
  while (dateQueue && dateQueue.length) {
    let take = 0, chars = 0;
    while (take + 1 < dateQueue.length && take < DATE_BATCH_MAX_ARGS) {
      const pairChars = dateQueue[take].length + dateQueue[take + 1].length + 6;
      if (take > 0 && chars + pairChars > DATE_BATCH_MAX_CHARS) break;
      chars += pairChars;
      take += 2;
    }
    const args = dateQueue.splice(0, take);
    dateQueueChars = Math.max(0, dateQueueChars - chars);
    const r = await run('ppdate', args, os.tmpdir(), 60000, true).catch((e) => ({ code: -1, err: String(e) }));
    if (r.code !== 0 && args.length > 2) {
      logLine(`ppdate batch (${args.length / 2} files) failed (code ${r.code}): ${tail(r)} - retrying per file`);
      for (let i = 0; i + 1 < args.length; i += 2) {
        await run('ppdate', [args[i], args[i + 1]], path.dirname(args[i + 1]), 15000, true).catch(() => {});
      }
    }
  }
}

/** Copy to "<dest>.pixelpress-part", check the copy byte for byte, and only then
 *  move the original to the Recycle Bin (overwrite mode) and rename into place. */
let undoLog = null; // entries of the running batch, written to last-batch.json when it ends
function undoNote(e) { if (undoLog) undoLog.push({ t: Date.now(), ...e }); }
async function placeOutput(finalTmp, dest, src, opts, srcStat, { standalone = false, releaseReserved = true } = {}) {
  const placed = {};
  const part = dest + '.pixelpress-part';
  let movedOriginal = false;
  try {
    try { await fsp.copyFile(finalTmp, part); } catch (e) { await fsp.rm(part, { force: true }).catch(() => {}); throw e; }
    const [a, b] = await Promise.all([sha256File(finalTmp), sha256File(part)]);
    if (a !== b) { await fsp.rm(part, { force: true }).catch(() => {}); throw new Error('copy to the destination was not identical - original untouched'); }
    if (!standalone) journalLog({ ev: 'part', src, dest, part, overwrite: opts.outputMode === 'overwrite' });
    if (opts.outputMode === 'overwrite') {
      try { await shell.trashItem(src); } catch (e) {
        // No Recycle Bin here (network drive, NAS): keep the original in a folder next to it.
        let bPath = null;
        try {
          const bdir = path.join(path.dirname(src), BACKUP_DIR);
          await fsp.mkdir(bdir, { recursive: true });
          bPath = await uniquePath(path.join(bdir, path.basename(src)));
          await fsp.rename(src, bPath);
          placed.backup = bPath;
        } catch (e2) { await fsp.rm(part, { force: true }).catch(() => {}); throw new Error('could not move the original aside (no Recycle Bin, no write access) - original untouched'); }
        finally { if (bPath) reservedNames.delete(bPath.toLowerCase()); }
      }
      movedOriginal = true;
      if (!standalone) journalLog({ ev: 'trashed', src });
    }
    try { await fsp.rename(part, dest); } catch (e) {
      if (movedOriginal) {
        const where = placed.backup ? `"${placed.backup}"` : 'the Recycle Bin';
        throw new Error(`Could not rename verified output into place (${e.code || e.message}). Original is in ${where}; verified output is at "${part}"`);
      }
      await fsp.rm(part, { force: true }).catch(() => {});
      throw e;
    }
  } finally {
    if (releaseReserved) reservedNames.delete(dest.toLowerCase());
  }
  if (!standalone) {
    try {
      const outSize = (await fsp.stat(dest)).size;
      if (opts.outputMode === 'overwrite') undoNote({ kind: 'replace', src, dest, backup: placed.backup || null, srcSize: srcStat.size, outSize });
      else undoNote({ kind: 'output', dest, outSize });
    } catch {}
  }
  await applyDates(dest, srcStat, opts, standalone);
  return placed;
}

// ---------------------------------------------------------------- batch journal
// Append-only log of the running batch. If the app or PC stops mid-batch, the next
// start finishes or removes half-written files and says what happened.
const journalPath = () => process.env.PIXELPRESS_JOURNAL || (process.env.PIXELPRESS_TEST ? null : path.join(app.getPath('userData'), 'batch-journal.log'));
let journalActive = false;
function journalLog(o) { const p = journalPath(); if (!p || !journalActive) return; try { fs.appendFileSync(p, JSON.stringify({ t: Date.now(), ...o }) + '\n'); } catch {} }
function journalStart(n) { const p = journalPath(); if (!p) return; journalActive = true; try { fs.writeFileSync(p, JSON.stringify({ t: Date.now(), ev: 'start', n }) + '\n'); } catch {} }
function journalEnd() { journalActive = false; const p = journalPath(); if (p) try { fs.rmSync(p, { force: true }); } catch {} }
function recoverOneJournal(p) {
  if (!p || !fs.existsSync(p)) return null;
  let lines = [];
  try { lines = fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch {}
  const total = (lines.find((l) => l.ev === 'start') || {}).n || 0;
  const done = new Set(lines.filter((l) => l.ev === 'done').map((l) => l.src));
  const trashed = new Set(lines.filter((l) => l.ev === 'trashed').map((l) => l.src));
  let finished = 0, removed = 0;
  for (const l of lines.filter((x) => x.ev === 'part' && !done.has(x.src))) {
    if (!fs.existsSync(l.part)) continue;
    try {
      if ((trashed.has(l.src) || l.overwrite) && !fs.existsSync(l.src)) { fs.renameSync(l.part, l.dest); finished++; } // original already in the Recycle Bin
      else { fs.rmSync(l.part, { force: true }); removed++; }
    } catch {}
  }
  try { fs.rmSync(p, { force: true }); } catch {}
  return { total, done: done.size, finished, removed };
}
/** Returns a short report of an interrupted batch (GUI or stale CLI), or null. */
function journalRecover() {
  const targets = [];
  const mainP = journalPath();
  if (mainP && fs.existsSync(mainP)) targets.push(mainP);
  if (!process.env.PIXELPRESS_JOURNAL && !process.env.PIXELPRESS_TEST) {
    try {
      const dir = app.getPath('userData');
      for (const n of fs.readdirSync(dir)) {
        const m = /^cli-journal(?:-(\d+))?\.log$/.exec(n);
        if (!m) continue;
        if (m[1] && isPidAlive(Number(m[1]))) continue;
        targets.push(path.join(dir, n));
      }
    } catch {}
  }
  let agg = null;
  for (const p of targets) {
    const r = recoverOneJournal(p);
    if (!r) continue;
    if (!agg) agg = r;
    else { agg.total += r.total; agg.done += r.done; agg.finished += r.finished; agg.removed += r.removed; }
  }
  return agg;
}

const sniffExt = (e) => /^\.(jpe?g|jfif)$/i.test(e || '');
const inFlightSrc = new Map(); // serialize concurrent workers targeting the exact same source file
function serializeSrc(srcPath, fn) {
  const k = pathKey(srcPath);
  const prev = inFlightSrc.get(k) || Promise.resolve();
  const runNext = prev.then(fn, fn);
  const tailP = runNext.catch(() => {});
  inFlightSrc.set(k, tailP);
  tailP.finally(() => { if (inFlightSrc.get(k) === tailP) inFlightSrc.delete(k); });
  return runNext;
}

async function compressOne(file, opts, outRoot, onStage) {
  return serializeSrc(file.path, async () => {
    let head = null;
    try {
      const fd = await fsp.open(file.path, 'r');
      try { const buf = Buffer.alloc(256 * 1024); const { bytesRead } = await fd.read(buf, 0, buf.length, 0); head = buf.subarray(0, bytesRead); }
      finally { await fd.close(); }
    } catch {}
    const need = memEstimate(head && imageDims(head), opts.speed);
    onStage('Waiting for memory');
    const got = await memAcquire(need);
    onStage('Reading file'); // the memory wait is over: never leave that label on a photo that is being worked on
    try { return await compressOneInner(file, opts, outRoot, onStage); } finally { memRelease(got); }
  });
}

/** Lossless repack of a JPEG: same decoded pixels, smaller file (optimized Huffman tables,
 *  progressive scans). Metadata and HDR gain map are carried over as in the lossy path.
 *  Returns the file name inside tmp, or null if not possible or not proven identical. */
async function losslessRepack(src, tmp, opts) {
  try {
    const buf = await fsp.readFile(src);
    if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    const app14 = extractApp14(buf);
    await fsp.writeFile(path.join(tmp, 'll_in.jpg'), buf);
    const a = ['-copy', 'none', '-optimize', ...(opts.progressive === false ? [] : ['-progressive']), '-outfile', 'll_core.jpg', 'll_in.jpg'];
    const r = await slotted(1, () => run('jpegtran', a, tmp));
    if (r.code !== 0 || !fs.existsSync(path.join(tmp, 'll_core.jpg'))) return null;
    let coreBuf = await fsp.readFile(path.join(tmp, 'll_core.jpg'));
    if (app14.length) {
      // Preserve Adobe APP14 color-transform marker (essential for YCCK/CMYK and Adobe RGB JPEGs).
      coreBuf = spliceApp14(coreBuf, app14);
      await fsp.writeFile(path.join(tmp, 'll_core.jpg'), coreBuf);
    }
    // Proof: both files must decode to exactly the same pixels.
    const d1 = await slotted(1, () => run('djpeg', ['-outfile', 'll_a.pnm', 'll_in.jpg'], tmp));
    const d2 = await slotted(1, () => run('djpeg', ['-outfile', 'll_b.pnm', 'll_core.jpg'], tmp));
    if (d1.code !== 0 || d2.code !== 0) return null;
    const [h1, h2] = await Promise.all([sha256File(path.join(tmp, 'll_a.pnm')), sha256File(path.join(tmp, 'll_b.pnm'))]);
    await fsp.rm(path.join(tmp, 'll_a.pnm'), { force: true }); await fsp.rm(path.join(tmp, 'll_b.pnm'), { force: true });
    if (h1 !== h2) return null;
    const mpf0 = extractMpf(buf);
    const out = finalizeJpeg({ metaSegs: metaSegmentsFromJpeg(buf) || [], mpf: mpf0, trailer: jpegTrailer(buf, mpf0), gates: { target: 'lossless' } }, coreBuf);
    await fsp.writeFile(path.join(tmp, 'll.jpg'), out);
    return { file: 'll.jpg', size: out.length, dims: imageDims(buf) };
  } catch { return null; }
}
const LOSSLESS_WIN = { key: 'lossless', label: 'Lossless repack', score: 100, setting: 'pixels identical', ext: '.jpg', belowTarget: false };

/** Output folder for one file: the chosen folder plus the file's sub-path (never outside it). */
function outDirFor(outRoot, file, opts) {
  if (!outRoot || opts.outputMode !== 'folder' || opts.keepStructure === false || !file.rel) return outRoot;
  const rel = path.normalize(file.rel);
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return outRoot;
  return path.join(outRoot, rel);
}
async function copyKeptOriginal(src, outExt, opts, outRoot) {
  const srcStat = await fsp.stat(src);
  const dest = await destinationFor(src, outExt, opts, outRoot);
  try { await fsp.copyFile(src, dest); } finally { reservedNames.delete(dest.toLowerCase()); }
  await applyDates(dest, srcStat, opts);
  undoNote({ kind: 'output', dest, outSize: srcStat.size });
  return dest;
}

async function compressOneInner(file, opts, outRootIn, onStage) {
  const outRoot = outDirFor(outRootIn, file, opts);
  const src = file.path;
  let tmp = null;
  // Original stays as it is - unless a lossless repack (identical pixels) saves at least 2 %.
  const keepOrRepack = async (note, extra, summary = [], keepExt = null) => {
    const jext = keepExt || (path.extname(src).toLowerCase() === '.jfif' ? '.jpg' : path.extname(src));
    if (opts.losslessFallback !== false && /\.(jpe?g|jfif)$/i.test(keepExt || src)) {
      onStage('Lossless repack');
      if (!tmp) tmp = await mkWorkDir();
      const ll = await losslessRepack(src, tmp, opts);
      if (ll && ll.size <= file.size * (1 - Math.max(0, opts.minLosslessSavings ?? 2) / 100)) {
        const f = path.join(tmp, ll.file);
        await verifyOutput(f, ll.dims);
        const st = await fsp.stat(src);
        const dest = await destinationFor(src, jext, opts, outRoot);
        const placed = await placeOutput(f, dest, src, opts, st);
        const errs = [...note.filter((n) => !/original kept/.test(n)), 'Repacked without any pixel change (lossless)'];
        if (placed.backup) errs.push(`No Recycle Bin on this drive - original kept in "${BACKUP_DIR}"`);
        journalLog({ ev: 'done', src });
        return { ok: true, dest, newSize: ll.size, keptOriginal: false, lossless: true, winner: { ...LOSSLESS_WIN }, candidates: summary, errors: errs, ...extra };
      }
    }
    if (opts.outputMode === 'overwrite') return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note, ...extra };
    const dest = await copyKeptOriginal(src, jext, opts, outRoot);
    return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note, ...extra };
  };
  try {
    if (!opts.reoptimize) {
      let hb;
      const fd = await fsp.open(src, 'r');
      try { const buf = Buffer.alloc(256 * 1024); const { bytesRead } = await fd.read(buf, 0, buf.length, 0); hb = buf.subarray(0, bytesRead); }
      finally { await fd.close(); }
      if (sniff(hb) === 'jpeg') {
        const rawExt = path.extname(src), lowExt = rawExt.toLowerCase();
        const jExt = /^\.(jpe?g|jfif)$/.test(lowExt) ? (lowExt === '.jfif' ? '.jpg' : rawExt) : '.jpg';
        const by = optimizedBy(hb);
        if (by) {
          const note = [`Already optimized by ${by} - kept as is (re-compressing would add loss)`];
          if (opts.outputMode === 'overwrite') return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: [], errors: note, alreadyOptimized: by };
          const dest = await copyKeptOriginal(src, jExt, opts, outRoot);
          return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: [], errors: note, alreadyOptimized: by };
        }
        // Already heavily compressed (messaging apps, web downloads): re-compressing only adds loss.
        const q = jpegQuality(hb), minQ = opts.skipBelowQuality ?? 75;
        if (q != null && minQ > 0 && q < minQ) {
          // Still verify the JPEG isn't truncated or damaged before treating it as a valid kept file.
          if (!tmp) tmp = await mkWorkDir();
          await fsp.copyFile(src, path.join(tmp, 'chk.jpg'));
          onStage('Checking file');
          const chk = await slotted(1, () => run('djpeg', ['-scale', '1/8', '-outfile', NULDEV, 'chk.jpg'], tmp));
          const state = jpegCheckResult(chk);
          if (state === 'truncated') throw new Error('JPEG is truncated or damaged (no end marker) - skipped to avoid saving a broken image');
          if (state === 'damaged') throw new Error('JPEG data is damaged - original left untouched (re-saving would bake in the damage)');
          return await keepOrRepack([`Already heavily compressed (JPEG quality about ${q}) - not re-compressed`], { sourceQuality: q }, [], jExt);
        }
      }
    }
    let b;
    try { b = await buildCandidates(file, opts, onStage); }
    catch (e) { if (e.keepLossless) return await keepOrRepack([e.message]); throw e; }
    tmp = b.tmp;
    const { candidates, errors, winner, ext, ctx } = b;
    const summary = summarize(candidates);
    if (!winner) {
      if (!errors.length || errors.every((x) => /skipped/.test(x))) {
        // Nothing applicable (e.g. transparent HEIC with JPEG-only output): keep the original untouched.
        const note = ['No enabled format supports this image (transparency) - original kept'];
        if (opts.outputMode === 'overwrite') return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
        const dest = await copyKeptOriginal(src, ext, opts, outRoot);
        return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
      }
      // Every result was turned down by a quality check (nothing failed technically): the photo
      // cannot be made smaller at this quality, so keep it - that is a result, not an error.
      if (errors.length && errors.every((x) => /- rejected$|skipped/.test(x))) {
        const note = ['No result passed the quality check at this target - original kept', ...errors];
        if (!b.ctx.isHeic && sniffExt(ext)) return await keepOrRepack(note, {}, summary, ext.toLowerCase() === '.jfif' ? '.jpg' : ext);
        if (opts.outputMode === 'overwrite') return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
        const dest = await copyKeptOriginal(src, ext, opts, outRoot);
        return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
      }
      return { ok: false, error: errors.join(' | '), candidates: summary };
    }

    let keptOriginal = false;
    let finalTmp = path.join(tmp, winner.file);
    // Same-format output: keep the original extension case (IMG_1.JPG stays .JPG, IMG_1.PNG stays .PNG),
    // so the name is unchanged in replace mode - it matters on case-sensitive drives such as a NAS.
    const sameExt = (winner.ext === '.jpg' && /\.jpe?g$/i.test(src)) || (winner.ext === '.png' && /\.png$/i.test(src));
    let outExt = sameExt ? path.extname(src) : winner.ext;
    let newSize = winner.size;
    const forceConvert = b.ctx.isHeic && opts.heicAlwaysConvert;
    const minSave = Math.max(0, opts.minSavings ?? 5) / 100;
    if (newSize > file.size * (1 - minSave) && !forceConvert) {
      errors.push(newSize < file.size ? `Saving under ${Math.round(minSave * 100)}% - original kept` : 'Already as small as it can get at this quality - original kept');
      keptOriginal = true; finalTmp = src; outExt = ext.toLowerCase() === '.jfif' ? '.jpg' : ext; newSize = file.size;
    }
    const srcStat = await fsp.stat(src);
    if (keptOriginal && !b.ctx.isHeic && /\.(jpe?g|jfif)$/i.test(ext)) return await keepOrRepack(errors, {}, summary, outExt);
    if (opts.outputMode === 'overwrite' && keptOriginal) {
      return { ok: true, dest: src, newSize, keptOriginal, winner: null, candidates: summary, errors };
    }
    if (!keptOriginal) {
      const d0 = b.ctx.dims;
      await verifyOutput(finalTmp, d0 && winner.ext === '.jpg' ? d0 : null);
    }
    const dest = await destinationFor(src, outExt, opts, outRoot);
    const placed = await placeOutput(finalTmp, dest, src, opts, srcStat);
    if (placed.backup) errors.push(`No Recycle Bin on this drive - original kept in "${BACKUP_DIR}"`);
    journalLog({ ev: 'done', src });

    return {
      ok: true, dest, newSize, keptOriginal, candidates: summary, errors,
      winner: keptOriginal ? null : { key: winner.key, label: winner.label, score: winner.score, grain: winner.grain, ba: winner.ba, setting: winner.setting, ext: winner.ext, belowTarget: !!winner.belowTarget },
    };
  } catch (e) {
    return { ok: false, error: friendlyError(e) };
  } finally {
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------- single-image sessions
// The single-image view keeps every candidate on disk so the user can preview
// and pick one. Sessions are cleaned up when replaced or when the app quits.
const sessions = new Map();
let sessionSeq = 0;
async function dropSession(id) {
  const s = sessions.get(id);
  if (s) { sessions.delete(id); await fsp.rm(s.tmp, { recursive: true, force: true }).catch(() => {}); }
}
app.on('will-quit', () => { for (const s of sessions.values()) { try { fs.rmSync(s.tmp, { recursive: true, force: true }); } catch {} } });

/** Browser-viewable preview of a candidate (JPEG XL decoded to PNG via djxl). */
async function previewPath(s, c) {
  const p = path.join(s.tmp, c.file);
  if (c.ext !== '.jxl') return p;
  const png = c.file + '.preview.png';
  if (!fs.existsSync(path.join(s.tmp, png))) {
    const r = await run('djxl', [c.file, png], s.tmp);
    if (r.code !== 0) return null;
  }
  return path.join(s.tmp, png);
}

// ---------------------------------------------------------------- IPC
let cancelFlag = false;
ipcMain.handle('expand', (_e, paths) => expandPaths(paths));
// E2E automation hook (only active when PIXELPRESS_E2E is set): replaces native dialogs.
const E2E = process.env.PIXELPRESS_E2E ? JSON.parse(process.env.PIXELPRESS_E2E) : null;
ipcMain.handle('pick-files', async () => {
  if (E2E) return expandPaths(E2E.files || []);
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'jfif', 'heic', 'heif', 'png'] }] });
  return r.canceled ? [] : expandPaths(r.filePaths);
});
ipcMain.handle('pick-folder-input', async () => {
  if (E2E) return expandPaths(E2E.folders || []);
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'] });
  return r.canceled ? [] : expandPaths(r.filePaths);
});
ipcMain.handle('pick-output', async () => {
  if (E2E) return E2E.output || null;
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
const OPEN_EXT = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.heic', '.heif', '.webp', '.avif', '.jxl']);
ipcMain.handle('reveal', (_e, p) => { if (typeof p === 'string' && p) shell.showItemInFolder(p); });
ipcMain.handle('open', (_e, p) => {
  if (typeof p !== 'string' || !OPEN_EXT.has(path.extname(p).toLowerCase())) return '';
  return shell.openPath(p);
});
ipcMain.handle('cancel', () => { cancelFlag = true; for (const p of CHILDREN) { try { p.kill(); } catch {} } });
ipcMain.handle('cpu-count', () => os.cpus().length);

ipcMain.handle('analyze', async (e, { file, opts, prevId }) => {
  if (prevId != null) await dropSession(prevId);
  const id = ++sessionSeq;
  let head = null;
  try {
    const fd = await fsp.open(file.path, 'r');
    try { const buf = Buffer.alloc(256 * 1024); const { bytesRead } = await fd.read(buf, 0, buf.length, 0); head = buf.subarray(0, bytesRead); }
    finally { await fd.close(); }
  } catch {}
  const got = await memAcquire(memEstimate(head && imageDims(head), opts.speed));
  try {
    const b = await buildCandidates(file, opts, (stage) => e.sender.send('analyze-progress', { id, stage }));
    const s = { tmp: b.tmp, src: file.path, size: file.size, ext: b.ext, candidates: b.candidates, dims: b.ctx.dims };
    sessions.set(id, s);
    const cands = [];
    for (const c of b.candidates) cands.push({ ...summarize([c])[0], preview: await previewPath(s, c) });
    return { ok: true, id, candidates: cands, winnerKey: b.winner ? b.winner.key : null, errors: b.errors, original: path.join(b.tmp, b.ctx.inName) };
  } catch (err) {
    return { ok: false, id, error: String(err.message || err) };
  } finally {
    memRelease(got);
  }
});
ipcMain.handle('save-candidate', async (_e, { id, key, mode, opts, outRoot }) => {
  const s = sessions.get(id); if (!s) return { ok: false, error: 'Session expired, analyze again.' };
  const c = s.candidates.find((x) => x.key === key); if (!c) return { ok: false, error: 'Unknown result' };
  let dest;
  let reservedByMe = false;
  if (mode === 'saveas') {
    const stem = path.basename(s.src, path.extname(s.src));
    const r = E2E ? { canceled: false, filePath: path.join(E2E.output, path.basename(s.src, path.extname(s.src)) + '-optimized' + c.ext) } : await dialog.showSaveDialog(win, {
      defaultPath: path.join(path.dirname(s.src), stem + '-optimized' + c.ext),
      filters: [{ name: c.label, extensions: [c.ext.slice(1)] }],
    });
    if (r.canceled) return { ok: false, cancelled: true };
    dest = r.filePath;
  } else {
    const sameExt = (c.ext === '.jpg' && /\.jpe?g$/i.test(s.src)) || (c.ext === '.png' && /\.png$/i.test(s.src));
    dest = await destinationFor(s.src, sameExt ? path.extname(s.src) : c.ext, opts, outRoot);
    reservedByMe = !(opts.outputMode === 'overwrite' && dest.toLowerCase() === s.src.toLowerCase());
  }
  try {
    const f = path.join(s.tmp, c.file);
    await verifyOutput(f, c.ext === '.jpg' ? s.dims : null);
    const st = await fsp.stat(s.src);
    await placeOutput(f, dest, s.src, mode === 'saveas' ? { ...opts, outputMode: 'saveas' } : opts, st, { standalone: true, releaseReserved: reservedByMe });
  } catch (e) { if (reservedByMe) reservedNames.delete(dest.toLowerCase()); return { ok: false, error: friendlyError(e) }; }
  return { ok: true, dest };
});
ipcMain.handle('drop-session', (_e, id) => dropSession(id));

/** Plain wording for the common file-system failures; the technical text stays in brackets. */
function friendlyError(e) {
  const raw = String((e && e.message) || e);
  const msg = { ENOSPC: 'Not enough disk space (output or temp drive is full) - original untouched',
    ENOENT: 'File or folder not found (moved, renamed or deleted?)',
    EACCES: 'No permission to read or write here - original untouched', EPERM: 'No permission to read or write here - original untouched',
    EBUSY: 'File is in use by another program - original untouched', EROFS: 'Drive is read-only - original untouched',
    ENAMETOOLONG: 'File path is too long for this drive' }[e && e.code];
  return msg ? `${msg} [${raw.slice(0, 160)}]` : raw;
}
/** One batch at a time: a batch owns the journal, the undo list, the reserved names and the
 *  date queue, so a second call waits for the running one instead of sharing them. */
let batchChain = Promise.resolve();
function runBatch(files, opts, outRoot, send) {
  const p = batchChain.then(() => runBatchNow(files, opts, outRoot, send));
  batchChain = p.catch(() => {});
  return p;
}
async function runBatchNow(files, opts, outRoot, send) {
  cancelFlag = false;
  reservedNames.clear();
  journalStart(files.length);
  undoLog = [];
  dateQueue = [];
  dateQueueChars = 0;
  resetProfile();
  const started = Date.now();
  const workers = Math.max(1, Math.min(opts.threads || 1, files.length));
  let i = 0;
  async function worker() {
    while (!cancelFlag && i < files.length) {
      const idx = i++;
      send({ idx, status: 'working', stage: 'starting' });
      const r = await compressOne(files[idx], opts, outRoot, (stage) => send({ idx, status: 'working', stage }));
      if (cancelFlag && !r.ok) { send({ idx, status: 'queued' }); continue; } // stopped by Cancel, nothing was changed
      if (!r.ok) logLine(`${files[idx].path}: ${r.error}`);
      send({ idx, status: r.ok ? 'done' : 'error', ...r });
    }
  }
  try { await Promise.all(Array.from({ length: workers }, worker)); }
  finally { await flushDates(); dateQueue = null; dateQueueChars = 0; }
  journalEnd();
  const ms = Date.now() - started;
  logLine(`batch: ${files.length} files, ${opts.speed}, ${workers} jobs, ${(ms / 1000).toFixed(1)} s (${Math.round(ms / Math.max(1, files.length))} ms/photo), tools ${JSON.stringify(getProfile())}`);
  const entries = undoLog; undoLog = null;
  if (entries.length) saveUndo({ when: started, mode: opts.outputMode, entries });
  return { cancelled: cancelFlag, undoable: entries.length };
}
ipcMain.handle('compress', (e, { files, opts, outRoot }) => runBatch(files, opts, outRoot, (d) => e.sender.send('progress', d)));

// ---------------------------------------------------------------- undo last batch
const undoPath = () => process.env.PIXELPRESS_UNDO || (process.env.PIXELPRESS_TEST ? null : path.join(app.getPath('userData'), 'last-batch.json'));
function saveUndo(m) {
  const p = undoPath();
  if (!p) return;
  const tmpP = `${p}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmpP, JSON.stringify(m)); fs.renameSync(tmpP, p); }
  catch { try { fs.rmSync(tmpP, { force: true }); } catch {} }
}
function loadUndo() { const p = undoPath(); if (!p) return null; try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function undoInfo() {
  const m = loadUndo();
  if (!m || !m.entries || !m.entries.length) return null;
  return { when: m.when, mode: m.mode, outputs: m.entries.filter((e) => e.kind === 'output').length, replaced: m.entries.filter((e) => e.kind === 'replace').length };
}
/** Windows Recycle Bin: every deleted file is a pair "$I<id>" (original path, size, time) and
 *  "$R<id>" (the file itself) in <drive>\$Recycle.Bin\<user id>. Find the pair for `src`. */
function parseRecycleInfo(buf) {
  try {
    const ver = Number(buf.readBigInt64LE(0));
    const size = Number(buf.readBigInt64LE(8));
    const when = Number(buf.readBigInt64LE(16) / 10000n) - 11644473600000; // FILETIME -> ms
    let p;
    if (ver === 2) { const n = buf.readInt32LE(24); if (n < 0) return null; p = buf.toString('utf16le', 28, Math.min(buf.length, 28 + n * 2)); }
    else p = buf.toString('utf16le', 24, Math.min(buf.length, 24 + 520));
    return { size, when, path: p.replace(/\0.*$/s, '') };
  } catch { return null; }
}
function recycleFind(src, afterMs, size) {
  const root = process.env.PIXELPRESS_RECYCLE || path.join(path.parse(src).root, '$Recycle.Bin');
  let best = null;
  let sids = []; try { sids = fs.readdirSync(root); } catch { return null; }
  for (const sid of sids) {
    const dir = path.join(root, sid);
    let names = []; try { names = fs.readdirSync(dir); } catch { continue; } // other users' bins are not readable
    for (const n of names) {
      if (!/^\$I/i.test(n)) continue;
      let info = null; try { info = parseRecycleInfo(fs.readFileSync(path.join(dir, n))); } catch {}
      if (!info || info.path.toLowerCase() !== src.toLowerCase() || info.when < afterMs - 60000) continue;
      const r = path.join(dir, '$R' + n.slice(2));
      if (!fs.existsSync(r)) continue;
      if (size != null && info.size !== size) continue;
      if (!best || info.when > best.when) best = { i: path.join(dir, n), r, when: info.when };
    }
  }
  return best;
}
/** Put everything back as it was before the last batch. Each step is checked; a photo that
 *  can't be restored keeps its optimized file and is reported, never lost. */
async function undoLastBatch() {
  const m = loadUndo();
  if (!m || !m.entries || !m.entries.length) return { ok: false, error: 'Nothing to undo' };
  const res = { restored: 0, removed: 0, failed: [] };
  const left = [];
  for (const e of m.entries.slice().reverse()) {
    try {
      if (e.kind === 'output') {
        // Our own output next to an untouched original: remove it (only if it is still our file).
        if (fs.existsSync(e.dest)) {
          if (fs.statSync(e.dest).size !== e.outSize) throw new Error('file was changed after the batch - left as it is');
          try { await shell.trashItem(e.dest); } catch { await fsp.rm(e.dest, { force: true }); }
        }
        res.removed++;
        continue;
      }
      // Replaced original: find it (backup folder on a NAS, otherwise the Recycle Bin).
      let from = null, info = null;
      if (e.backup && fs.existsSync(e.backup)) from = e.backup;
      else { info = recycleFind(e.src, m.when, e.srcSize); if (info) from = info.r; }
      if (!from) throw new Error('original not found in the Recycle Bin (emptied?) - optimized file kept');
      const aside = e.dest + '.pixelpress-undo';
      const hadDest = fs.existsSync(e.dest);
      if (hadDest && fs.statSync(e.dest).size !== e.outSize) throw new Error('file was changed after the batch - left as it is');
      if (hadDest) await fsp.rename(e.dest, aside);
      try {
        if (fs.existsSync(e.src)) throw new Error('another file now has the original name');
        await fsp.rename(from, e.src);
        if (fs.statSync(e.src).size !== e.srcSize) { await fsp.rename(e.src, from); throw new Error('restored file has the wrong size'); }
      } catch (err) {
        if (hadDest && !fs.existsSync(e.dest)) await fsp.rename(aside, e.dest).catch(() => {}); // put the optimized file back
        throw err;
      }
      if (info) await fsp.rm(info.i, { force: true });
      if (hadDest) await fsp.rm(aside, { force: true });
      if (e.backup) { try { await fsp.rmdir(path.dirname(e.backup)); } catch {} } // only if now empty
      res.restored++;
    } catch (err) {
      res.failed.push({ file: e.src || e.dest, error: String(err.message || err) });
      left.push(e);
    }
  }
  const p = undoPath();
  if (left.length) saveUndo({ ...m, entries: left.reverse() });
  else if (p) { try { fs.rmSync(p, { force: true }); } catch {} }
  logLine(`undo: restored ${res.restored}, removed ${res.removed}, failed ${res.failed.length}`);
  return { ok: true, ...res };
}
ipcMain.handle('undo-info', () => undoInfo());
ipcMain.handle('undo-last', () => undoLastBatch());


// ---------------------------------------------------------------- command line
const DEFAULT_OPTS = {
  mode: 'smart', speed: 'instant', target: 80, formats: { jpegli: true, mozjpeg: true, webp: false, avif: false, jxl: false },
  compatMargin: 10, pngLossy: false, heicAlwaysConvert: false, autoRotate: true, outputMode: 'sub', progressive: true, progressiveLevel: 'auto', chroma444: false,
  keepDates: true, threads: 4, avifSpeed: 6, oxipngLevel: 3, minSavings: 5, skipBelowQuality: 75,
};
const CLI_HELP = `PixelPress command line

  pixelpress <files or folders...> [options]

Output (default: a "compressed" folder next to each original)
  --out <folder>       write results into this folder (sub-folders are kept)
  --replace            replace the originals (originals go to the Recycle Bin)

Options
  --speed <s>          instant (default), fast, balanced, max
  --quality <n>        quality target 60-95 (default 80 = Auto)
  --pack <mode>        JPEG packing: auto (default), smallest, faster, fastest
  --jobs <n>           photos processed at the same time (default: CPU cores, max 16)
  --min-saving <n>     keep the original if the saving is under n percent (default 5)
  --skip-below <n>     do not re-compress JPEGs below this quality (default 75, 0 = off)
  --no-rotate          do not turn rotated photos upright
  --report <file>      write a report (.csv or .json)
  --quiet              only print the summary
  --help               this text

Exit code: 0 all fine, 1 at least one file failed, 2 wrong arguments.`;
const CLI_PACK = { auto: 'auto', smallest: 2, faster: 1, fastest: 0 };
function parseCli(argv) {
  const o = { paths: [], opts: { ...DEFAULT_OPTS, formats: { ...DEFAULT_OPTS.formats }, threads: Math.max(1, Math.min(os.cpus().length, 16)) }, outRoot: null, report: null, quiet: false, help: false };
  const num = (v, lo, hi, name) => { const n = Number(v); if (v == null || !Number.isFinite(n) || n < lo || n > hi) throw new Error(`${name} needs a number from ${lo} to ${hi}`); return n; };
  let hasOut = false, hasReplace = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--help' || a === '-h' || a === '/?') o.help = true;
    else if (a === '--out') { hasOut = true; o.outRoot = path.resolve(next()); o.opts.outputMode = 'folder'; }
    else if (a === '--replace') { hasReplace = true; o.opts.outputMode = 'overwrite'; }
    else if (a === '--speed') { const v = next(); if (!SPEED[v]) throw new Error('--speed must be instant, fast, balanced or max'); o.opts.speed = v; }
    else if (a === '--quality') o.opts.target = num(next(), 60, 95, '--quality');
    else if (a === '--pack') { const v = next(); if (!Object.prototype.hasOwnProperty.call(CLI_PACK, v)) throw new Error('--pack must be auto, smallest, faster or fastest'); o.opts.progressiveLevel = CLI_PACK[v]; }
    else if (a === '--jobs') o.opts.threads = Math.round(num(next(), 1, 64, '--jobs'));
    else if (a === '--min-saving') o.opts.minSavings = num(next(), 0, 50, '--min-saving');
    else if (a === '--skip-below') o.opts.skipBelowQuality = num(next(), 0, 95, '--skip-below');
    else if (a === '--no-rotate') o.opts.autoRotate = false;
    else if (a === '--report') o.report = path.resolve(next());
    else if (a === '--quiet') o.quiet = true;
    else if (/^--/.test(a)) { if (/^--(no-sandbox|remote-debugging|enable-|disable-|user-data-dir|inspect)/.test(a)) continue; throw new Error(`Unknown option ${a}`); }
    else o.paths.push(path.resolve(a));
  }
  if (hasOut && hasReplace) throw new Error('Use either --out or --replace, not both');
  return o;
}
async function runCli(argv) {
  let c;
  try { c = parseCli(argv); } catch (e) { console.log('Error: ' + e.message + '\n\n' + CLI_HELP); return 2; }
  if (c.help || !c.paths.length) { console.log(CLI_HELP); return c.help ? 0 : 2; }
  const missing = c.paths.filter((p) => !fs.existsSync(p));
  if (missing.length) { console.log('Error: not found: ' + missing.join(', ')); return 2; }
  process.env.PIXELPRESS_JOURNAL = path.join(app.getPath('userData'), `cli-journal-${process.pid}.log`); // per-process CLI journal, recovered on GUI startup if crashed
  const files = await expandPaths(c.paths);
  if (!files.length) { console.log('No supported images found (JPEG, HEIC, PNG).'); return 0; }
  if (c.outRoot) await fsp.mkdir(c.outRoot, { recursive: true });
  const mb = (n) => (n / 1048576).toFixed(2) + ' MB';
  const rows = new Array(files.length); let done = 0;
  const t0 = Date.now();
  await runBatch(files, c.opts, c.outRoot, (d) => {
    if (d.status !== 'done' && d.status !== 'error') return;
    const f = files[d.idx]; done++;
    const what = d.status === 'error' ? 'error' : d.keptOriginal ? 'kept' : d.lossless ? 'lossless' : 'optimized';
    rows[d.idx] = { file: f.path, result: what, before: f.size, after: d.status === 'error' ? f.size : d.newSize, output: d.dest || '',
      encoder: d.winner ? d.winner.label : '', setting: d.winner ? d.winner.setting : '', note: d.error || (d.errors || []).join('; ') };
    if (!c.quiet) {
      const r = rows[d.idx], pct = r.before ? Math.round((1 - r.after / r.before) * 100) : 0;
      console.log(`[${done}/${files.length}] ${path.basename(f.path)}  ${what === 'error' ? 'ERROR ' + r.note : what === 'kept' ? 'kept' + (r.note ? ' (' + r.note + ')' : '') : `${mb(r.before)} -> ${mb(r.after)}  -${pct}%  ${r.encoder} ${r.setting}`}`);
    }
  });
  const all = rows.filter(Boolean);
  const before = all.reduce((a, r) => a + r.before, 0), after = all.reduce((a, r) => a + r.after, 0);
  const errs = all.filter((r) => r.result === 'error').length;
  console.log(`\n${all.length} files: ${all.filter((r) => r.result === 'optimized' || r.result === 'lossless').length} optimized, ${all.filter((r) => r.result === 'kept').length} kept, ${errs} failed`);
  console.log(`${mb(before)} -> ${mb(after)}  saved ${mb(before - after)} (${before ? Math.round((1 - after / before) * 100) : 0}%) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (c.report) {
    try {
      if (/\.json$/i.test(c.report)) await fsp.writeFile(c.report, JSON.stringify({ files: all, before, after }, null, 2));
      else {
        const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
        await fsp.writeFile(c.report, '\uFEFF' + ['file,result,before_bytes,after_bytes,saved_percent,encoder,setting,output,note',
          ...all.map((r) => [q(r.file), r.result, r.before, r.after, r.before ? ((1 - r.after / r.before) * 100).toFixed(1) : 0, q(r.encoder), q(r.setting), q(r.output), q(r.note)].join(','))].join('\r\n') + '\r\n');
      }
      console.log('Report: ' + c.report);
    } catch (e) { console.log('Could not write the report: ' + e.message); }
  }
  return errs ? 1 : 0;
}

if (process.env.PIXELPRESS_TEST) module.exports = { APP_VERSION, jpegliProgLevel, applyDates, msToFiletime, sniff, jpegSegments, jpegComponents, jpegNeedsDecode, jpegEnd, jpegTrailer, jpegCheckResult, parseCli, runCli, runBatch, undoLastBatch, undoInfo, parseRecycleInfo, recycleFind, outDirFor, looksLikeGraphic, exifMake, exifUpright, fixContainerLengths, extractApp14, spliceApp14, cleanStaleTemp, losslessRepack, jpegSampling, jpegQuality, journalRecover, journalLog, journalStart, placeOutput, verifyOutput, optimizedBy, addComment, MEM, imageDims, memEstimate, extractMpf, attachMpf, SLOTS, resetProfile, getProfile, compressOne, buildCandidates, transplantJpegMetadata, metaSegmentsFromJpeg, searchEncoder, jpegOrientation, pngHasAlpha, pngHasIcc, pngMetaSegments, expandPaths };
