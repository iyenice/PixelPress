// Stress cases for the engine: stop mid-batch, overlapping batches, full disk, full temp folder,
// vanished and unreadable sources, name collisions, odd and very long names.
// Run: PIXELPRESS_BINMAP='{"cjpegli":"..."}' node tests/stress_test.js <folder with at least 12 JPEG photos>
// Each case checks the invariants that must always hold: originals byte-identical, every output
// decodes, no ".pixelpress-part" files and no temp folders left behind, no unhandled errors.
const Module = require('module'); const fs = require('fs'); const path = require('path'); const os = require('os');
const crypto = require('crypto'); const { spawnSync } = require('child_process');
const handlers = {};
const fake = { app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {}, getPath: () => os.tmpdir() }, BrowserWindow: function () {},
  ipcMain: { handle(n, f) { handlers[n] = f; } }, dialog: {}, shell: { trashItem: async (p) => { fs.renameSync(p, p + '.trashed'); } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) } };
const load = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? fake : load.call(this, r, ...a); };
process.env.PIXELPRESS_TEST = 1;
const unhandled = []; process.on('unhandledRejection', (e) => unhandled.push(String(e && e.stack || e).slice(0, 300)));
const m = require('../src/main.js');
const BIN = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : {};
const djpeg = BIN.djpeg || 'djpeg';
const srcDir = process.argv[2];
if (!srcDir) { console.error('usage: node tests/stress_test.js <photo folder>'); process.exit(2); }
const photos = fs.readdirSync(srcDir).filter((f) => /\.jpe?g$/i.test(f)).sort().slice(0, 24).map((f) => path.join(srcDir, f));
const O = (x = {}) => ({ mode: 'smart', speed: 'instant', target: 80, formats: { jpegli: true, mozjpeg: true }, compatMargin: 10, autoRotate: true, keepDates: true,
  threads: 4, oxipngLevel: 2, outputMode: 'folder', progressive: true, minSavings: 5, skipBelowQuality: 75, ...x });
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const NULDEV = process.platform === 'win32' ? 'NUL' : '/dev/null';
const decodes = (f) => { const r = spawnSync(djpeg, ['-scale', '1/8', '-outfile', NULDEV, f], { encoding: 'utf8' }); return r.status === 0 && !/premature|corrupt/i.test(r.stderr); };
const tmpDirs = () => fs.readdirSync(os.tmpdir()).filter((x) => /^pixelpress-/.test(x)).length;
const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]) : [];
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`); };
const mk = (n) => fs.mkdtempSync(path.join(os.tmpdir(), 'ppstress-' + n + '-'));
/** Copy n photos into a fresh folder; returns [{path,size,rel,hash}] */
function stage(n, names) {
  const d = mk('in');
  return photos.slice(0, n).map((p, i) => { const t = path.join(d, names ? names[i] : path.basename(p)); fs.mkdirSync(path.dirname(t), { recursive: true }); fs.copyFileSync(p, t); return { path: t, size: fs.statSync(t).size, rel: '', hash: sha(t) }; });
}
async function batch(files, opts, out) {
  const res = {};
  const r = await m.runBatch(files.map(({ path: p, size, rel }) => ({ path: p, size, rel })), opts, out, (d) => { if (d.status === 'done' || d.status === 'error' || d.status === 'queued') res[d.idx] = d; });
  return { r, res: files.map((_, i) => res[i]) };
}
function invariants(name, files, outDirs, t0) {
  check(`${name}: originals unchanged`, files.every((f) => !fs.existsSync(f.path) || sha(f.path) === f.hash));
  const outs = outDirs.flatMap(walk);
  check(`${name}: no part files left`, !outs.some((f) => /pixelpress-part/.test(f)) && !files.some((f) => walk(path.dirname(f.path)).some((x) => /pixelpress-part/.test(x))));
  const bad = outs.filter((f) => /\.jpe?g$/i.test(f) && !decodes(f));
  check(`${name}: every output decodes`, !bad.length, bad.slice(0, 3).join(', '));
  check(`${name}: no temp folders left`, tmpDirs() === t0, `${t0} -> ${tmpDirs()}`);
  return outs;
}

(async () => {
  if (photos.length < 12) { console.error('need at least 12 JPEG photos'); process.exit(2); }
  let t0 = tmpDirs();

  // A. Stop in the middle of a batch
  { const files = stage(16); const out = mk('out'); let done = 0;
    const p = m.runBatch(files.map(({ path: q, size }) => ({ path: q, size, rel: '' })), O({ threads: 4 }), out, (d) => { if (d.status === 'done' && ++done === 3) handlers.cancel(); });
    const r = await p;
    const outs = invariants('stop', files, [out], t0);
    check('stop: batch reports it was stopped and did not finish everything', r.cancelled === true && outs.length < files.length, `${outs.length} of ${files.length} written`);
    // and the next batch runs normally
    const b2 = await batch(files, O(), mk('out'));
    check('stop: next batch runs normally', b2.r.cancelled === false && b2.res.every((x) => x && x.status === 'done'));
  }

  // B. Same batch twice into the same folder
  { t0 = tmpDirs(); const files = stage(6); const out = mk('out');
    const a = await batch(files, O(), out); const first = walk(out).map((f) => [f, sha(f)]);
    const b = await batch(files, O(), out);
    const outs = invariants('repeat', files, [out], t0);
    check('repeat: both runs succeed', [...a.res, ...b.res].every((x) => x && x.status === 'done'));
    check('repeat: first run\'s outputs not overwritten', first.every(([f, h]) => fs.existsSync(f) && sha(f) === h) && outs.length === 12, `${outs.length} files`);
  }

  // C. Two batches at the same time (second window action while a batch runs)
  { t0 = tmpDirs(); const f1 = stage(6), f2 = stage(6); const o1 = mk('out'), o2 = mk('out');
    const [a, b] = await Promise.all([batch(f1, O(), o1), batch(f2, O(), o2)]);
    invariants('overlap', [...f1, ...f2], [o1, o2], t0);
    const ok = (x) => x && (x.status === 'done' || x.status === 'error');
    check('overlap: every file ends as done or a clean error (none lost)', [...a.res, ...b.res].every(ok), JSON.stringify([...a.res, ...b.res].map((x) => x && x.status)));
    check('overlap: outputs written for all', walk(o1).length + walk(o2).length === 12, `${walk(o1).length}+${walk(o2).length}`);
  }

  // D. Name collisions: same name from two folders, same file listed twice, differing only in case
  { t0 = tmpDirs(); const files = stage(4, ['a/IMG.jpg', 'b/IMG.jpg', 'c/img.JPG', 'd/IMG.jpeg']); files.push({ ...files[0] }); const out = mk('out');
    const r = await batch(files, O(), out);
    const outs = invariants('collision', files, [out], t0);
    check('collision: five results, five different files', r.res.every((x) => x && x.status === 'done') && new Set(r.res.map((x) => x.dest)).size === 5 && outs.length === 5 && (process.platform !== 'win32' || new Set(r.res.map((x) => x.dest.toLowerCase())).size === 5), outs.map((f) => path.basename(f)).join(' | '));
  }

  // E. Odd and very long names
  { t0 = tmpDirs(); const long = 'x'.repeat(200) + '.jpg';
    const names = ['-dash first.jpg', 'ünï cödé 日本語 ğüşiöç.jpg', "quote's & (1) %TEMP% ^caret!.jpg", '..dots..name..jpg', ' leading space.jpg', long, path.join(...Array(12).fill('deep-folder-name-0123456789'), 'deep.jpg')];
    const files = stage(names.length, names); const out = mk('out');
    const r = await batch(files, O(), out);
    invariants('names', files, [out], t0);
    check('names: all processed', r.res.every((x) => x && x.status === 'done'), r.res.map((x) => x && (x.status === 'done' ? 'ok' : x.error)).join(' | '));
    check('names: output keeps the name', r.res.every((x, i) => x && x.dest && path.basename(x.dest) === path.basename(files[i].path)));
  }

  // F. Sources that vanish, are empty, are folders or are not images
  { t0 = tmpDirs(); const files = stage(5); const out = mk('out');
    fs.rmSync(files[1].path); fs.writeFileSync(files[2].path, ''); files[2].hash = sha(files[2].path);
    fs.writeFileSync(files[3].path, crypto.randomBytes(50000)); files[3].hash = sha(files[3].path);
    const cut = fs.readFileSync(files[4].path); fs.writeFileSync(files[4].path, cut.subarray(0, cut.length >> 1)); files[4].hash = sha(files[4].path);
    const r = await batch(files, O(), out);
    invariants('bad sources', files, [out], t0);
    check('bad sources: good file done, the other four are clean errors', r.res[0].status === 'done' && r.res.slice(1).every((x) => x && x.status === 'error' && x.error), r.res.slice(1).map((x) => x && x.error).join(' | '));
  }

  // G. Output folder on a full disk, then temp folder on a full disk (needs root + tmpfs; skipped otherwise)
  for (const which of ['output', 'temp']) {
    const mnt = mk('full'); const mounted = spawnSync('mount', ['-t', 'tmpfs', '-o', 'size=3m', 'tmpfs', mnt]).status === 0;
    if (!mounted) { console.log(`SKIP full ${which} disk (cannot mount tmpfs)`); continue; }
    try {
      const files = stage(6); const out = which === 'output' ? mnt : mk('out'); const oldTmp = process.env.TMPDIR;
      t0 = tmpDirs();
      if (which === 'temp') process.env.TMPDIR = mnt;
      let r; try { r = await batch(files, O(), out); } finally { if (which === 'temp') { if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp; } }
      check(`full ${which} disk: originals unchanged`, files.every((f) => sha(f.path) === f.hash));
      const outs = walk(out);
      check(`full ${which} disk: no part files, every written output decodes`, !outs.some((f) => /pixelpress-part/.test(f)) && outs.filter((f) => /\.jpe?g$/i.test(f)).every(decodes), `${outs.length} written`);
      check(`full ${which} disk: failures are reported as errors, nothing hangs`, r.res.every((x) => x && (x.status === 'done' || (x.status === 'error' && x.error))) && r.res.some((x) => x.status === 'error'), [...new Set(r.res.filter((x) => x.status === 'error').map((x) => String(x.error).slice(0, 90)))].join(' | '));
      check(`full ${which} disk: no temp folders left`, tmpDirs() === t0 && !fs.readdirSync(mnt).some((x) => /^pixelpress-/.test(x)), `${t0} -> ${tmpDirs()}; in mount: ${fs.readdirSync(mnt).filter((x) => /^pixelpress-/.test(x)).length}`);
    } finally { spawnSync('umount', [mnt]); }
  }

  // H. Replace mode: outputs replace originals, nothing else appears in the folder
  { t0 = tmpDirs(); const files = stage(6); const dir = path.dirname(files[0].path);
    const r = await batch(files, O({ outputMode: 'overwrite' }), null);
    const left = fs.readdirSync(dir);
    check('replace: every photo replaced or kept, originals in the (simulated) Recycle Bin', r.res.every((x) => x && x.status === 'done') && files.every((f) => fs.existsSync(f.path) && decodes(f.path)));
    check('replace: replaced originals are intact in the bin', files.every((f, i) => r.res[i].keptOriginal ? sha(f.path) === f.hash : fs.existsSync(f.path + '.trashed') && sha(f.path + '.trashed') === f.hash));
    check('replace: no stray files', left.every((n) => /\.jpe?g(\.trashed)?$/i.test(n)) && !left.some((n) => /part/.test(n)), left.filter((n) => !/\.jpe?g(\.trashed)?$/i.test(n)).join(', '));
    check('replace: no temp folders left', tmpDirs() === t0);
  }

  check('no unhandled errors in any case', !unhandled.length, unhandled.slice(0, 2).join(' || '));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
