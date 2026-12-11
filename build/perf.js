// Per-stage timing of the real engine.
// Env overrides:
//   PIXELPRESS_BINMAP  JSON map of encoder name -> binary path (auto-built from LIBJXL_TOOLS_DIR / MOZJPEG_BUILD_DIR on non-Windows if unset)
//   LIBJXL_TOOLS_DIR   Directory containing cjpegli, ppscore, ssimulacra2, butteraugli_main (default: <repo>/out/libjxl/tools)
//   MOZJPEG_BUILD_DIR  Directory containing cjpeg-static, djpeg-static (default: <repo>/out/mozjpeg)
//   ENGINE             Path to engine entrypoint (default: <repo>/src/main.js)
//   DIR                Input photo directory (default: <tmpdir>/pixelpress-perf)
//   OUT_DIR            Output directory (default: <DIR>/out)
//   TARGET             SSIMULACRA2 target (default: 80)
//   SLOTS              Override memory slot limit
//   JSONOUT            Optional JSON file path to write total elapsed seconds
'use strict';
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');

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

if (!process.env.PIXELPRESS_BINMAP && process.platform !== 'win32') {
  const jxlTools = process.env.LIBJXL_TOOLS_DIR || path.join(REPO_ROOT, 'out', 'libjxl', 'tools');
  const mozDir = process.env.MOZJPEG_BUILD_DIR || path.join(REPO_ROOT, 'out', 'mozjpeg');
  process.env.PIXELPRESS_BINMAP = JSON.stringify({
    cjpegli: path.join(jxlTools, 'cjpegli'),
    ssimulacra2: path.join(jxlTools, 'ssimulacra2'),
    butteraugli: path.join(jxlTools, 'butteraugli_main'),
    ppscore: path.join(jxlTools, 'ppscore'),
    djpeg: path.join(mozDir, 'djpeg-static'),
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
process.env.PIXELPRESS_TEST = '1';
process.env.PIXELPRESS_PROFILE = '1';

// Per-tool timing for any engine version: wrap child_process.spawn.
const cp = require('child_process');
const origSpawn = cp.spawn;
const SP = {};
cp.spawn = function (cmd, args, o) {
  const p = origSpawn.call(this, cmd, args, o);
  const t = Date.now();
  const k = path.basename(cmd).replace(/\.exe$/, '');
  p.on('close', () => {
    if (k === 'ppscore') return;
    const e = SP[k] || (SP[k] = { n: 0, ms: 0 });
    e.n++;
    e.ms += Date.now() - t;
  });
  return p;
};

const m = require(process.env.ENGINE || path.join(REPO_ROOT, 'src', 'main.js'));
(async () => {
  const mode = process.argv[2] || 'balanced';
  const DIR = process.env.DIR || path.join(os.tmpdir(), 'pixelpress-perf');
  const OUT = process.env.OUT_DIR || path.join(DIR, 'out');
  if (!fs.existsSync(DIR)) {
    console.error(`Input directory not found: ${DIR} (set DIR=<photo-folder>)`);
    process.exit(2);
  }
  const files = fs.readdirSync(DIR).filter((f) => !f.startsWith('out') && fs.statSync(path.join(DIR, f)).isFile()).sort();
  fs.mkdirSync(OUT, { recursive: true });
  if (process.env.SLOTS && m.SLOTS) m.SLOTS.limit = Number(process.env.SLOTS);
  const opts = {
    mode: 'smart',
    speed: mode,
    iterations: 6,
    target: Number(process.env.TARGET || 80),
    formats: { jpegli: true, mozjpeg: true, webp: false, avif: false, jxl: false },
    compatMargin: 10,
    pngLossy: false,
    outputMode: 'folder',
    progressive: true,
    chroma444: false,
    keepDates: false,
    threads: Number(process.argv[3] || 2),
    avifSpeed: 6,
    oxipngLevel: 3,
  };
  const tAll = Date.now();
  for (const f of files) {
    const p = path.join(DIR, f);
    const t = Date.now();
    if (m.resetProfile) m.resetProfile();
    for (const k in SP) delete SP[k];
    const r = await m.compressOne({ path: p, size: fs.statSync(p).size }, opts, OUT, () => {});
    const prof = Object.assign(
      {},
      m.getProfile ? m.getProfile() : {},
      Object.fromEntries(Object.entries(SP).map(([k, v]) => ['spawn:' + k, `${v.n}x ${(v.ms / 1000).toFixed(1)}s`]))
    );
    console.log(
      f.padEnd(14),
      ((Date.now() - t) / 1000).toFixed(1).padStart(6) + 's',
      r.winner
        ? `${r.winner.label} ${r.winner.setting} s2=${r.winner.score == null ? '-' : r.winner.score.toFixed(2)} grain=${r.winner.grain} ba=${r.winner.ba} ${r.newSize} probes=${(r.candidates || []).map((c) => c.label + ':' + c.probes).join(',')}`
        : (r.keptOriginal ? 'kept' : r.error),
      JSON.stringify(prof)
    );
  }
  const total = (Date.now() - tAll) / 1000;
  console.log('TOTAL', total.toFixed(1) + 's');
  if (process.env.JSONOUT) fs.writeFileSync(process.env.JSONOUT, JSON.stringify({ total }));
})();
