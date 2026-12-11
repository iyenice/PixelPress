// Per-stage timing of the real engine (Linux builds of the same encoders).
const Module = require('module'); const path = require('path'); const fs = require('fs');
const fakeElectron = { app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {} }, BrowserWindow: function () {}, ipcMain: { handle() {} }, dialog: {}, shell: { trashItem: async () => {} }, nativeImage: {} };
const orig = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? fakeElectron : orig.call(this, r, ...a); };
const B = '/home/claude/src/libjxl/b/tools/';
process.env.PIXELPRESS_BINMAP = JSON.stringify({ cjpegli: B + 'cjpegli', ssimulacra2: B + 'ssimulacra2', butteraugli: B + 'butteraugli_main', ppscore: B + 'ppscore', djpeg: '/home/claude/src/mozjpeg/b/djpeg-static', mozcjpeg: '/home/claude/src/mozjpeg/b/cjpeg-static', cjxl: '/usr/bin/cjxl', djxl: '/usr/bin/djxl', cwebp: '/usr/bin/cwebp', dwebp: '/usr/bin/dwebp', avifenc: '/usr/bin/avifenc', avifdec: '/usr/bin/avifdec', oxipng: '/home/claude/test/linbin/oxipng' });
process.env.PIXELPRESS_TEST = 1; process.env.PIXELPRESS_PROFILE = 1;
// Per-tool timing for any engine version: wrap child_process.spawn.
const cp = require('child_process'); const origSpawn = cp.spawn; const SP = {};
cp.spawn = function (cmd, args, o) { const p = origSpawn.call(this, cmd, args, o); const t = Date.now(); const k = path.basename(cmd).replace(/\.exe$/, '');
  p.on('close', () => { if (k === 'ppscore') return; const e = SP[k] || (SP[k] = { n: 0, ms: 0 }); e.n++; e.ms += Date.now() - t; }); return p; };
const m = require(process.env.ENGINE || '/home/claude/jpegli-studio/src/main.js');
(async () => {
  const mode = process.argv[2] || 'balanced';
  const DIR = process.env.DIR || '/tmp/perf'; const files = fs.readdirSync(DIR).filter((f) => !f.startsWith('out')).sort();
  fs.mkdirSync('/tmp/perf/out', { recursive: true }); if (process.env.SLOTS && m.SLOTS) m.SLOTS.limit = Number(process.env.SLOTS);
  const opts = { mode: 'smart', speed: mode, iterations: 6, target: Number(process.env.TARGET || 80), formats: { jpegli: true, mozjpeg: true, webp: false, avif: false, jxl: false }, compatMargin: 10, pngLossy: false,
    outputMode: 'folder', progressive: true, chroma444: false, keepDates: false, threads: Number(process.argv[3] || 2), iterations: 6, avifSpeed: 6, oxipngLevel: 3 };
  const tAll = Date.now();
  for (const f of files) {
    const p = path.join(DIR, f); const t = Date.now();
    m.resetProfile && m.resetProfile(); for (const k in SP) delete SP[k];
    const r = await m.compressOne({ path: p, size: fs.statSync(p).size }, opts, '/tmp/perf/out', () => {});
    const prof = Object.assign({}, m.getProfile ? m.getProfile() : {}, Object.fromEntries(Object.entries(SP).map(([k, v]) => ['spawn:' + k, `${v.n}x ${(v.ms / 1000).toFixed(1)}s`])));
    console.log(f.padEnd(14), ((Date.now() - t) / 1000).toFixed(1).padStart(6) + 's', r.winner ? `${r.winner.label} ${r.winner.setting} s2=${r.winner.score == null ? "-" : r.winner.score.toFixed(2)} grain=${r.winner.grain} ba=${r.winner.ba} ${r.newSize} probes=${(r.candidates||[]).map(c=>c.label+':'+c.probes).join(',')}` : (r.keptOriginal ? 'kept' : r.error), JSON.stringify(prof));
  }
  console.log('TOTAL', ((Date.now() - tAll) / 1000).toFixed(1) + 's');
  fs.writeFileSync(process.env.JSONOUT || '/dev/null', JSON.stringify({ total: (Date.now() - tAll) / 1000 }));
})();
