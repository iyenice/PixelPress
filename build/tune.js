// Product benchmark on the user's 111 photos: PixelPress engine vs JPEGmini's actual outputs.
const Module = require('module'); const path = require('path'); const fs = require('fs'); const { spawnSync } = require('child_process');
const fakeElectron = { app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {} }, BrowserWindow: function () {}, ipcMain: { handle() {} }, dialog: {}, shell: { trashItem: async () => {} }, nativeImage: {} };
const orig = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? fakeElectron : orig.call(this, r, ...a); };
const B = '/home/claude/src/libjxl/b/tools/';
process.env.PIXELPRESS_BINMAP = JSON.stringify({ cjpegli: B + 'cjpegli', ppscore: B + 'ppscore', ssimulacra2: B + 'ssimulacra2', mozcjpeg: '/home/claude/src/mozjpeg/b/cjpeg-static', cjxl: '/usr/bin/cjxl', djxl: '/usr/bin/djxl', cwebp: '/usr/bin/cwebp', dwebp: '/usr/bin/dwebp', avifenc: '/usr/bin/avifenc', avifdec: '/usr/bin/avifdec', oxipng: '/home/claude/test/linbin/oxipng' });
process.env.PIXELPRESS_TEST = 1;
const m = require('/home/claude/jpegli-studio/src/main.js');
const O = '/mnt/user-data/uploads/PixelPress-samples/original', M = '/mnt/user-data/uploads/PixelPress-samples/jpeg-mini';
const tag = process.argv[2] || 'auto';
const OUT = `/home/claude/tune/out_${tag}`; fs.mkdirSync(OUT, { recursive: true });
const opts = { mode: 'smart', speed: process.env.SPEED || 'balanced', target: Number(process.env.TARGET || 80), grainMin: process.env.GRAIN ? Number(process.env.GRAIN) : undefined,
  baMax: process.env.BAMAX ? Number(process.env.BAMAX) : undefined,
  formats: { jpegli: true, mozjpeg: process.env.NOMOZ ? false : true, webp: false, avif: false, jxl: false }, compatMargin: 10, pngLossy: false,
  outputMode: 'folder', progressive: true, chroma444: false, keepDates: false, threads: 1, avifSpeed: 6, oxipngLevel: 3 };
m.SLOTS.limit = Number(process.env.SLOTS || 2);
const mini = {}; for (const f of fs.readdirSync(M)) mini[f.replace(/\.[^.]+$/, '').toLowerCase()] = f;
const resFile = `/home/claude/tune/res_${tag}.json`;
const done = fs.existsSync(resFile) ? JSON.parse(fs.readFileSync(resFile)) : [];
const have = new Set(done.map((r) => r.file));
let files = fs.readdirSync(O).sort();
if (process.env.LIMIT) files = files.slice(0, Number(process.env.LIMIT));
if (process.env.EVERY) files = files.filter((_, i) => i % Number(process.env.EVERY) === 0);
(async () => {
  for (const f of files) {
    if (have.has(f)) continue;
    const p = path.join(O, f); const size = fs.statSync(p).size; const t = Date.now();
    m.resetProfile();
    const r = await m.compressOne({ path: p, size }, opts, OUT, () => {});
    const ms = Date.now() - t;
    // Score both outputs against the original with the same checker (incl. localized Butteraugli).
    const mf = path.join(M, mini[f.replace(/\.[^.]+$/, '').toLowerCase()]);
    const q = spawnSync(B + 'ppscore', [p], { input: `BA ${mf}\n` + (r.ok && !r.keptOriginal ? `BA ${r.dest}\n` : ''), encoding: 'utf8', maxBuffer: 1 << 24 });
    const lines = q.stdout.split('\n').filter((l) => l.startsWith('OK')).map((l) => l.split(/\s+/));
    const pq = (L) => L && { s2: +L[1], ba: +L[2], ba3: +L[3], grain: +L[4] };
    const rec = { file: f, size, ms, prof: m.getProfile(), ok: r.ok, kept: r.keptOriginal, err: r.error, pp: r.ok ? r.newSize : null, ppWinner: r.winner,
      mini: fs.statSync(mf).size, qMini: pq(lines[0]), qPP: r.ok && !r.keptOriginal ? pq(lines[1]) : null, candidates: r.candidates };
    done.push(rec); fs.writeFileSync(resFile, JSON.stringify(done));
    console.log(f.padEnd(26), (ms / 1000).toFixed(1).padStart(5) + 's', 'orig', (size / 1e6).toFixed(2), 'mini', (rec.mini / 1e6).toFixed(2), rec.qMini && rec.qMini.s2.toFixed(1),
      'pp', rec.pp && (rec.pp / 1e6).toFixed(2), rec.qPP && rec.qPP.s2.toFixed(1), r.winner ? r.winner.label + ' ' + r.winner.setting : (r.keptOriginal ? 'kept' : r.error), JSON.stringify(rec.prof));
  }
  console.log('DONE');
})();
