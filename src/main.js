'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');

// Portable: settings, log, undo record, cache and work files live in "data" next to PixelPress.exe.
// Must run before anything asks Electron for a path or takes the single-instance lock.
const portable = process.env.PIXELPRESS_TEST ? { portableState: () => ({ portable: false }) } : require('./engine/portable');
if (!process.env.PIXELPRESS_TEST) portable.setupPortable(app);

const runtime = require('./engine/runtime');
const media = require('./engine/media');
const codecs = require('./engine/codecs');
const safety = require('./engine/safety');
const pipeline = require('./engine/pipeline');
const cli = require('./engine/cli');

// ---------------------------------------------------------------- runtime wiring
const BINMAP = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : null; // test harness only

// Command line: "PixelPress.exe --cli <files or folders> [options]" (see runCli). No window, and it
// may run next to an open PixelPress window, so it takes no single-instance lock.
const CLI_AT = process.env.PIXELPRESS_TEST ? -1 : process.argv.indexOf('--cli');
const IS_CLI = CLI_AT >= 0;

runtime.initRuntime({ binmap: BINMAP, isCli: IS_CLI, binRoot: path.join(__dirname, '..', 'bin') });

// ---------------------------------------------------------------- window & lifecycle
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

if (IS_CLI) { try { app.disableHardwareAcceleration(); } catch {} }
if (IS_CLI) { /* no lock */ }
else if (!process.env.PIXELPRESS_TEST && !process.env.PIXELPRESS_E2E && !app.requestSingleInstanceLock()) app.quit();
else if (!process.env.PIXELPRESS_TEST) app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
if (!process.env.PIXELPRESS_TEST) process.on('uncaughtException', (e) => runtime.logLine('uncaught: ' + (e && e.stack || e)));

if (IS_CLI) app.whenReady().then(async () => {
  let code = 1;
  try { code = await cli.runCli(process.argv.slice(CLI_AT + 1)); } catch (e) { console.log('Error: ' + (e && e.message || e)); }
  if (process.env.PP_EXIT_FILE) { try { fs.writeFileSync(process.env.PP_EXIT_FILE, String(code)); } catch {} }
  const flush = (s) => new Promise((res) => { if (!s || s.destroyed || !s.writable) return res(); try { s.write('', () => res()); } catch { res(); } });
  await Promise.race([Promise.all([flush(process.stdout), flush(process.stderr)]), new Promise((res) => setTimeout(res, 500))]);
  app.exit(code);
});
else if (!process.env.PIXELPRESS_TEST) app.whenReady().then(() => {
  runtime.cleanStaleTemp();
  { const p = portable.portableState(); runtime.logLine(p.portable ? `portable data folder: ${p.dataDir}${p.copied && p.copied.length ? ` (copied from the old AppData profile: ${p.copied.join(', ')})` : ''}` : `portable data folder not used: ${p.reason}`); }
  runtime.logLine(`start ${app.getVersion()} ${os.release()} ${os.cpus().length} cores ${Math.round(os.totalmem() / 1e9)} GB`);
  createWindow();
  const r = safety.journalRecover();
  if (r) {
    const msg = `The last batch was interrupted after ${r.done} of ${r.total} photos.` +
      (r.finished ? ` ${r.finished} half-finished file(s) were completed.` : '') +
      (r.removed ? ` ${r.removed} unfinished temporary file(s) were removed; their originals are untouched.` : '') +
      ' Photos not listed as finished were not changed.';
    dialog.showMessageBox(win, { type: 'info', title: 'PixelPress', message: 'Previous batch interrupted', detail: msg });
  }
});
app.on('window-all-closed', () => { if (!IS_CLI) app.quit(); });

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
    const r = await runtime.run('djxl', [c.file, png], s.tmp);
    if (r.code !== 0) return null;
  }
  return path.join(s.tmp, png);
}

// ---------------------------------------------------------------- IPC
ipcMain.handle('expand', (_e, paths) => safety.expandPaths(paths));

// E2E automation hook (only active when PIXELPRESS_E2E is set): replaces native dialogs.
const E2E = process.env.PIXELPRESS_E2E ? JSON.parse(process.env.PIXELPRESS_E2E) : null;

ipcMain.handle('pick-files', async () => {
  if (E2E) return safety.expandPaths(E2E.files || []);
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'jfif', 'heic', 'heif', 'png', 'webp', 'tif', 'tiff'] }] });
  return r.canceled ? [] : safety.expandPaths(r.filePaths);
});

ipcMain.handle('pick-folder-input', async () => {
  if (E2E) return safety.expandPaths(E2E.folders || []);
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'] });
  return r.canceled ? [] : safety.expandPaths(r.filePaths);
});

ipcMain.handle('pick-output', async () => {
  if (E2E) return E2E.output || null;
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

const OPEN_EXT = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.heic', '.heif', '.webp', '.avif', '.jxl', '.tif', '.tiff']);
ipcMain.handle('reveal', (_e, p) => { if (typeof p === 'string' && p) shell.showItemInFolder(p); });
ipcMain.handle('open', (_e, p) => {
  if (typeof p !== 'string' || !OPEN_EXT.has(path.extname(p).toLowerCase())) return '';
  return shell.openPath(p);
});
ipcMain.handle('cancel', () => pipeline.cancelBatch());
ipcMain.handle('cpu-count', () => os.cpus().length);

// ---------------------------------------------------------------- About
const REPO_URL = 'https://github.com/iyenice/PixelPress';
function dataFolder() {
  const p = portable.portableState();
  return p.portable ? p.dataDir : app.getPath('userData');
}
function licencesFile() {
  // THIRD_PARTY.txt sits next to PixelPress.exe in the zip; the encoders' own licence texts are in resources\bin\licenses.
  const cands = [path.join(path.dirname(process.execPath), 'THIRD_PARTY.txt'), path.join(__dirname, '..', 'THIRD_PARTY.txt'), path.join(runtime.binDir(), 'licenses')];
  return cands.find((c) => fs.existsSync(c)) || null;
}
ipcMain.handle('about-info', () => {
  const p = portable.portableState();
  return { version: runtime.APP_VERSION, electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
    dataDir: dataFolder(), portable: !!p.portable, portableReason: p.reason || '' };
});
ipcMain.handle('about-open', async (_e, what) => {
  // Fixed targets only: the window cannot ask to open any other address or file.
  if (what === 'github') { await shell.openExternal(REPO_URL); return true; }
  if (what === 'licences') { const f = licencesFile(); if (f) await shell.openPath(f); return !!f; }
  if (what === 'data') { const d = dataFolder(); try { fs.mkdirSync(d, { recursive: true }); } catch {} await shell.openPath(d); return true; }
  return false;
});

ipcMain.handle('analyze', async (e, { file, opts, prevId }) => {
  if (prevId != null) await dropSession(prevId);
  const id = ++sessionSeq;
  let head = null;
  try {
    const fd = await fsp.open(file.path, 'r');
    try { const buf = Buffer.alloc(256 * 1024); const { bytesRead } = await fd.read(buf, 0, buf.length, 0); head = buf.subarray(0, bytesRead); }
    finally { await fd.close(); }
  } catch {}
  const got = await runtime.memAcquire(media.memEstimate(head && media.imageDims(head), opts.speed));
  try {
    const b = await codecs.buildCandidates(file, opts, (stage) => { if (!e.sender.isDestroyed()) e.sender.send('analyze-progress', { id, stage }); });
    const s = { tmp: b.tmp, src: file.path, size: file.size, ext: b.ext, candidates: b.candidates, dims: b.ctx.dims };
    sessions.set(id, s);
    const cands = [];
    for (const c of b.candidates) cands.push({ ...codecs.summarize([c])[0], preview: await previewPath(s, c) });
    return { ok: true, id, candidates: cands, winnerKey: b.winner ? b.winner.key : null, errors: b.errors, original: path.join(b.tmp, b.ctx.inName) };
  } catch (err) {
    return { ok: false, id, error: String(err.message || err) };
  } finally {
    runtime.memRelease(got);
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
    dest = await safety.destinationFor(s.src, sameExt ? path.extname(s.src) : c.ext, opts, outRoot);
    reservedByMe = !(opts.outputMode === 'overwrite' && dest.toLowerCase() === s.src.toLowerCase());
  }
  try {
    const f = path.join(s.tmp, c.file);
    await safety.verifyOutput(f, c.ext === '.jpg' ? s.dims : null);
    const st = await fsp.stat(s.src);
    await safety.placeOutput(f, dest, s.src, mode === 'saveas' ? { ...opts, outputMode: 'saveas' } : opts, st, { standalone: true, releaseReserved: reservedByMe });
  } catch (e) { if (reservedByMe) safety.releaseReservedPath(dest); return { ok: false, error: runtime.friendlyError(e) }; }
  return { ok: true, dest };
});

ipcMain.handle('drop-session', (_e, id) => dropSession(id));
ipcMain.handle('compress', (e, { files, opts, outRoot }) => pipeline.runBatch(files, opts, outRoot, (d) => { if (!e.sender.isDestroyed()) e.sender.send('progress', d); }));
ipcMain.handle('undo-info', () => safety.undoInfo());
ipcMain.handle('undo-last', () => safety.undoLastBatch());

if (process.env.PIXELPRESS_TEST) module.exports = { APP_VERSION: runtime.APP_VERSION, jpegliProgLevel: codecs.jpegliProgLevel, applyDates: safety.applyDates, msToFiletime: safety.msToFiletime, sniff: media.sniff, jpegSegments: media.jpegSegments, jpegComponents: media.jpegComponents, jpegNeedsDecode: media.jpegNeedsDecode, jpegEnd: media.jpegEnd, jpegTrailer: media.jpegTrailer, jpegCheckResult: media.jpegCheckResult, parseCli: cli.parseCli, runCli: cli.runCli, runBatch: pipeline.runBatch, undoLastBatch: safety.undoLastBatch, undoInfo: safety.undoInfo, parseRecycleInfo: safety.parseRecycleInfo, recycleFind: safety.recycleFind, outDirFor: safety.outDirFor, looksLikeGraphic: media.looksLikeGraphic, exifMake: media.exifMake, exifUpright: media.exifUpright, fixContainerLengths: media.fixContainerLengths, extractApp14: media.extractApp14, spliceApp14: media.spliceApp14, cleanStaleTemp: runtime.cleanStaleTemp, losslessRepack: codecs.losslessRepack, jpegSampling: media.jpegSampling, jpegQuality: media.jpegQuality, journalRecover: safety.journalRecover, journalLog: safety.journalLog, journalStart: safety.journalStart, placeOutput: safety.placeOutput, verifyOutput: safety.verifyOutput, optimizedBy: media.optimizedBy, addComment: media.addComment, MEM: runtime.MEM, imageDims: media.imageDims, memEstimate: media.memEstimate, extractMpf: media.extractMpf, attachMpf: media.attachMpf, SLOTS: runtime.SLOTS, resetProfile: runtime.resetProfile, getProfile: runtime.getProfile, compressOne: pipeline.compressOne, buildCandidates: codecs.buildCandidates, transplantJpegMetadata: media.transplantJpegMetadata, metaSegmentsFromJpeg: media.metaSegmentsFromJpeg, searchEncoder: codecs.searchEncoder, jpegOrientation: media.jpegOrientation, pngHasAlpha: media.pngHasAlpha, pngHasIcc: media.pngHasIcc, pngMetaSegments: media.pngMetaSegments, expandPaths: safety.expandPaths };
