'use strict';
const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { spawn } = require('child_process');
const crypto = require('crypto');

const APP_VERSION = (() => {
  try { return require('../../package.json').version; } catch { return '1.1.0'; }
})();

const NULDEV = process.platform === 'win32' ? 'NUL' : '/dev/null';
const CHILDREN = new Set(); // running encoder/scorer processes, so Cancel can stop them

let binmap = null;
let binRoot = path.join(__dirname, '..', '..', 'bin');

// Every heavy process (encoder or scorer request) holds slots from one global pool,
// so batch workers x encoders x scorer threads never oversubscribe the CPU.
const SLOTS = { limit: Math.max(1, os.cpus().length - 1), used: 0, q: [] };

// The quality checker holds float copies of the photo: roughly 100 MB per megapixel
// below 16 MP and ~95 MB/MP in its low-memory mode above that, plus encoder buffers.
// Batch workers wait for budget, so several 24-48 MP photos never run at once on a small machine.
const MEM = { limit: Math.max(1.5e9, os.totalmem() * 0.5), used: 0, q: [] };

function initRuntime({ binmap: map = null, isCli = false, binRoot: root } = {}) {
  binmap = map;
  if (root) binRoot = root;
  SLOTS.limit = Math.max(1, isCli ? os.cpus().length : os.cpus().length - 1);
}

function binDir() {
  return app.isPackaged ? path.join(process.resourcesPath, 'bin') : binRoot;
}

const exe = (n) => (binmap ? binmap[n] : path.join(binDir(), n + '.exe'));
const hasMappedBin = (n) => !!(binmap && binmap[n]);
const hasBin = (n) => fs.existsSync(exe(n)) || hasMappedBin(n);

// Per-tool timing (count, total ms) for profiling.
let PROFILE = {};
const resetProfile = () => { PROFILE = {}; };
const recordProfile = (name, ms) => {
  const p = PROFILE[name] || (PROFILE[name] = { n: 0, ms: 0 });
  p.n++;
  p.ms += ms;
};
const getProfile = () => Object.fromEntries(Object.entries(PROFILE).map(([k, v]) => [k, `${v.n}x ${(v.ms / 1000).toFixed(1)}s`]));

/** Run a tool with cwd = per-image temp folder. Every file argument is a short
 *  ASCII name in that folder, so Turkish / non-ASCII Windows paths never reach
 *  the C/C++ command-line tools. */
function run(name, args, cwd, timeoutMs = 10 * 60 * 1000, noCancel = false) {
  const t0 = Date.now();
  return runRaw(name, args, cwd, timeoutMs, noCancel).then((r) => {
    recordProfile(name, Date.now() - t0);
    return r;
  });
}

function runRaw(name, args, cwd, timeoutMs, noCancel = false) {
  return new Promise((resolve) => {
    let out = '', err = '';
    let p;
    try { p = spawn(exe(name), args, { cwd, windowsHide: true }); }
    catch (e) { return resolve({ code: -1, out, err: String(e) }); }
    if (!noCancel) {
      CHILDREN.add(p);
      p.on('close', () => CHILDREN.delete(p));
      p.on('error', () => CHILDREN.delete(p));
    }
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: String(e) }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

const tail = (r) => (r.err || r.out || 'failed').trim().split(/\r?\n/).slice(-2).join(' ');

function killChildren() {
  for (const p of CHILDREN) { try { p.kill(); } catch {} }
}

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

async function slotted(n, fn) {
  await acquire(n);
  try { return await fn(); }
  finally { release(n); }
}

function memAcquire(bytes) {
  bytes = Math.min(bytes, MEM.limit);
  return new Promise((res) => {
    const go = () => { if (MEM.used === 0 || MEM.used + bytes <= MEM.limit) { MEM.used += bytes; res(bytes); return true; } return false; };
    if (!go()) MEM.q.push(go);
  });
}

function memRelease(bytes) {
  MEM.used -= bytes;
  while (MEM.q.length && MEM.q[0]()) MEM.q.shift();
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

const pathKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

const sha256File = (f) => new Promise((res, rej) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(f)
    .on('data', (d) => h.update(d))
    .on('end', () => res(h.digest('hex')))
    .on('error', rej);
});

/** Plain wording for the common file-system failures; the technical text stays in brackets. */
function friendlyError(e) {
  const raw = String((e && e.message) || e);
  const msg = {
    ENOSPC: 'Not enough disk space (output or temp drive is full) - original untouched',
    ENOENT: 'File or folder not found (moved, renamed or deleted?)',
    EACCES: 'No permission to read or write here - original untouched',
    EPERM: 'No permission to read or write here - original untouched',
    EBUSY: 'File is in use by another program - original untouched',
    EROFS: 'Drive is read-only - original untouched',
    ENAMETOOLONG: 'File path is too long for this drive',
  }[e && e.code];
  return msg ? `${msg} [${raw.slice(0, 160)}]` : raw;
}

module.exports = {
  APP_VERSION,
  NULDEV,
  CHILDREN,
  SLOTS,
  MEM,
  initRuntime,
  binDir,
  exe,
  hasBin,
  hasMappedBin,
  resetProfile,
  recordProfile,
  getProfile,
  run,
  runRaw,
  tail,
  killChildren,
  acquire,
  release,
  slotted,
  memAcquire,
  memRelease,
  isPidAlive,
  mkWorkDir,
  logLine,
  cleanStaleTemp,
  pathKey,
  sha256File,
  friendlyError,
};
