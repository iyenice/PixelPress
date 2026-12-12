'use strict';
// Portable mode: everything PixelPress writes for itself (settings, presets, log, undo record,
// crash journal, browser cache, crash dumps and temporary work files) goes into a "data" folder
// next to PixelPress.exe, never into AppData or the Windows temp folder.
// Only if that folder cannot be written (for example under Program Files, or on a read-only
// drive) does PixelPress fall back to the normal Windows locations, and the log says so.

const fs = require('fs');
const path = require('path');

let state = { portable: false, dataDir: null, reason: 'not set up' };

function writable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
    return true;
  } catch { return false; }
}

/** Copy (never move) the settings of an earlier, non-portable PixelPress the first time the data
 *  folder is created, so presets, settings and statistics are not lost. */
function copyOldProfile(oldDir, dataDir) {
  const copied = [];
  try {
    if (!oldDir || !fs.existsSync(oldDir) || path.resolve(oldDir) === path.resolve(dataDir)) return copied;
    for (const name of ['Local Storage', 'last-batch.json', 'pixelpress.log']) {
      const from = path.join(oldDir, name);
      if (!fs.existsSync(from)) continue;
      try { fs.cpSync(from, path.join(dataDir, name), { recursive: true, errorOnExist: false, force: false }); copied.push(name); } catch {}
    }
  } catch {}
  return copied;
}

/** Call once, before the app is ready and before anything reads app.getPath().
 *  baseDir: folder that holds PixelPress.exe (defaults to the running executable's folder). */
function setupPortable(app, { baseDir, env = process.env } = {}) {
  if (!app || typeof app.setPath !== 'function') { state = { portable: false, dataDir: null, reason: 'no app' }; return state; }
  if (env.PIXELPRESS_PORTABLE === '0') { state = { portable: false, dataDir: null, reason: 'turned off (PIXELPRESS_PORTABLE=0)' }; return state; }
  // Running from source (developer / tests): only when asked for, so the repo stays clean.
  if (!app.isPackaged && !env.PIXELPRESS_PORTABLE) { state = { portable: false, dataDir: null, reason: 'running from source' }; return state; }
  const base = baseDir || (env.PIXELPRESS_PORTABLE && env.PIXELPRESS_PORTABLE !== '1' ? env.PIXELPRESS_PORTABLE : path.dirname(process.execPath));
  const dataDir = path.join(base, 'data');
  const fresh = !fs.existsSync(dataDir);
  if (!writable(dataDir)) { state = { portable: false, dataDir: null, reason: `cannot write to ${dataDir}` }; return state; }
  const tempDir = path.join(dataDir, 'temp');
  try { fs.mkdirSync(tempDir, { recursive: true }); } catch {}
  let oldDir = null;
  try { oldDir = path.join(app.getPath('appData'), 'PixelPress'); } catch {}
  const copied = fresh ? copyOldProfile(oldDir, dataDir) : [];
  const set = (k, v) => { try { app.setPath(k, v); } catch {} };
  set('userData', dataDir);
  set('sessionData', dataDir);
  set('crashDumps', path.join(dataDir, 'crash-dumps'));
  set('logs', path.join(dataDir, 'logs'));
  set('temp', tempDir);
  // os.tmpdir() and every encoder started from here read these: work files stay in data\temp.
  env.TEMP = tempDir; env.TMP = tempDir; env.TMPDIR = tempDir;
  state = { portable: true, dataDir, reason: 'ok', copied };
  return state;
}

const portableState = () => state;

module.exports = { setupPortable, portableState, copyOldProfile };
