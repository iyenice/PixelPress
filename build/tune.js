// Product benchmark comparing PixelPress engine against reference (e.g. JPEGmini) outputs.
// Env overrides:
//   PIXELPRESS_BINMAP  JSON map of encoder name -> binary path
//   LIBJXL_TOOLS_DIR   Directory containing cjpegli, ppscore, ssimulacra2 (default: <repo>/out/libjxl/tools)
//   MOZJPEG_BUILD_DIR  Directory containing cjpeg-static (default: <repo>/out/mozjpeg)
//   ENGINE             Path to engine entrypoint (default: <repo>/src/main.js)
//   SAMPLES_DIR        Root folder containing original/ and jpeg-mini/ (default: <repo>/tests/samples)
//   ORIG_DIR           Original photos directory (default: <SAMPLES_DIR>/original)
//   MINI_DIR           Reference outputs directory (default: <SAMPLES_DIR>/jpeg-mini)
//   TUNE_DIR           Directory for benchmark outputs & JSON results (default: <repo>/out/tune)
//   SPEED, TARGET, GRAIN, BAMAX, NOMOZ, SLOTS, LIMIT, EVERY
'use strict';
const Module = require('module');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const fakeElectron = {
  app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {} },
  BrowserWindow: function () {},
  ipcMain: { handle() {} },
  dialog: {},
  shell: { trashItem: async () => {} },
  nativeImage: {},
};
const orig = Module._load;
Module._load = function (r, ...a) { return r === 'electron' ? fakeElectron : orig.call(this, r, ...a); };

const jxlTools = process.env.LIBJXL_TOOLS_DIR || path.join(REPO_ROOT, 'out', 'libjxl', 'tools');
const mozDir = process.env.MOZJPEG_BUILD_DIR || path.join(REPO_ROOT, 'out', 'mozjpeg');
if (!process.env.PIXELPRESS_BINMAP && process.platform !== 'win32') {
  process.env.PIXELPRESS_BINMAP = JSON.stringify({
    cjpegli: path.join(jxlTools, 'cjpegli'),
    ppscore: path.join(jxlTools, 'ppscore'),
    ssimulacra2: path.join(jxlTools, 'ssimulacra2'),
    mozcjpeg: path.join(mozDir, 'cjpeg-static'),
    cjxl: process.env.CJXL_BIN || 'cjxl',
    djxl: process.env.DJXL_BIN || 'djxl',
    cwebp: process.env.CWEBP_BIN || 'cwebp',
    dwebp: process.env.DWEBP_BIN || 'dwebp',
    avifenc: process.env.AVIFENC_BIN || 'avifenc',
    avifdec: process.env.AVIFDEC_BIN || 'avifdec',
    oxipng: process.env.OXIPNG_BIN || 'oxipng',
  });
}
const binMap = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : {};
const ppscoreBin = process.env.PPSCORE_BIN || binMap.ppscore || (
  process.platform === 'win32' ? path.join(REPO_ROOT, 'bin', 'ppscore.exe') : path.join(jxlTools, 'ppscore')
);
process.env.PIXELPRESS_TEST = '1';

const m = require(process.env.ENGINE || path.join(REPO_ROOT, 'src', 'main.js'));
const SAMPLES_DIR = process.env.SAMPLES_DIR || path.join(REPO_ROOT, 'tests', 'samples');
const O = process.env.ORIG_DIR || path.join(SAMPLES_DIR, 'original');
const M = process.env.MINI_DIR || path.join(SAMPLES_DIR, 'jpeg-mini');
if (!fs.existsSync(O) || !fs.existsSync(M)) {
  console.error(`Sample directories not found: ORIG_DIR=${O}, MINI_DIR=${M} (set SAMPLES_DIR or ORIG_DIR/MINI_DIR)`);
  process.exit(2);
}

const tag = process.argv[2] || 'auto';
const TUNE_DIR = process.env.TUNE_DIR || path.join(REPO_ROOT, 'out', 'tune');
const OUT = path.join(TUNE_DIR, `out_${tag}`);
fs.mkdirSync(OUT, { recursive: true });

const opts = {
  mode: 'smart',
  speed: process.env.SPEED || 'balanced',
  target: Number(process.env.TARGET || 80),
  grainMin: process.env.GRAIN ? Number(process.env.GRAIN) : undefined,
  baMax: process.env.BAMAX ? Number(process.env.BAMAX) : undefined,
  formats: { jpegli: true, mozjpeg: process.env.NOMOZ ? false : true, webp: false, avif: false, jxl: false },
  compatMargin: 10,
  pngLossy: false,
  outputMode: 'folder',
  progressive: true,
  chroma444: false,
  keepDates: false,
  threads: 1,
  avifSpeed: 6,
  oxipngLevel: 3,
};
m.SLOTS.limit = Number(process.env.SLOTS || 2);

const mini = {};
for (const f of fs.readdirSync(M)) mini[f.replace(/\.[^.]+$/, '').toLowerCase()] = f;
const resFile = path.join(TUNE_DIR, `res_${tag}.json`);
const done = fs.existsSync(resFile) ? JSON.parse(fs.readFileSync(resFile, 'utf8')) : [];
const have = new Set(done.map((r) => r.file));
let files = fs.readdirSync(O).sort();
if (process.env.LIMIT) files = files.slice(0, Number(process.env.LIMIT));
if (process.env.EVERY) files = files.filter((_, i) => i % Number(process.env.EVERY) === 0);

(async () => {
  for (const f of files) {
    if (have.has(f)) continue;
    const p = path.join(O, f);
    const size = fs.statSync(p).size;
    const t = Date.now();
    m.resetProfile();
    const r = await m.compressOne({ path: p, size }, opts, OUT, () => {});
    const ms = Date.now() - t;
    // Score both outputs against the original with the same checker (incl. localized Butteraugli).
    const miniName = mini[f.replace(/\.[^.]+$/, '').toLowerCase()];
    const mf = miniName ? path.join(M, miniName) : null;
    const inputs = [];
    if (mf) inputs.push(`BA ${mf}`);
    if (r.ok && !r.keptOriginal) inputs.push(`BA ${r.dest}`);
    const q = inputs.length
      ? spawnSync(ppscoreBin, [p], { input: inputs.join('\n') + '\n', encoding: 'utf8', maxBuffer: 1 << 24 })
      : { stdout: '' };
    const lines = (q.stdout || '').split('\n').filter((l) => l.startsWith('OK')).map((l) => l.split(/\s+/));
    const pq = (L) => L && { s2: +L[1], ba: +L[2], ba3: +L[3], grain: +L[4] };
    const qMini = mf ? pq(lines[0]) : null;
    const qPP = r.ok && !r.keptOriginal ? pq(lines[mf ? 1 : 0]) : null;
    const rec = {
      file: f,
      size,
      ms,
      prof: m.getProfile(),
      ok: r.ok,
      kept: r.keptOriginal,
      err: r.error,
      pp: r.ok ? r.newSize : null,
      ppWinner: r.winner,
      mini: mf ? fs.statSync(mf).size : null,
      qMini,
      qPP,
      candidates: r.candidates,
    };
    done.push(rec);
    fs.writeFileSync(resFile, JSON.stringify(done));
    console.log(
      f.padEnd(26),
      (ms / 1000).toFixed(1).padStart(5) + 's',
      'orig', (size / 1e6).toFixed(2),
      'mini', rec.mini ? (rec.mini / 1e6).toFixed(2) : '-',
      rec.qMini && rec.qMini.s2.toFixed(1),
      'pp', rec.pp && (rec.pp / 1e6).toFixed(2),
      rec.qPP && rec.qPP.s2.toFixed(1),
      r.winner ? r.winner.label + ' ' + r.winner.setting : (r.keptOriginal ? 'kept' : r.error),
      JSON.stringify(rec.prof)
    );
  }
  console.log('DONE');
})();
