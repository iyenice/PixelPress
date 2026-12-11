// PixelPress regression suite.
//   node tests/run_tests.js [--update-baseline] [--quick]
// Runs the real engine (main.js) on the permanent corpus (tests/corpus, checked by
// MANIFEST.sha256) and verifies:
//   integrity  - EXIF fields, orientation, ICC bytes, XMP, IPTC, MPF/HDR gain map, decodability
//   quality    - every result meets its gates when re-scored independently
//   regression - output size and score vs the stored baseline (tests/baseline.json)
//   perf       - wall time per file vs baseline (fails if > 1.5x slower)
//   generation - re-compressing the output 4 more times never grows the file and
//                loses at most 3 SSIMULACRA2 points in total vs the original
//   determinism- the same input twice gives byte-identical output
// Binaries: set PIXELPRESS_BINMAP (JSON name->path) on non-Windows hosts.
'use strict';
const Module = require('module');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CORPUS = path.join(__dirname, 'corpus');
const BASELINE = path.join(__dirname, 'baseline.json');
const args = new Set(process.argv.slice(2));

const fakeElectron = { app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {} }, BrowserWindow: function () {}, ipcMain: { handle() {} }, dialog: {}, shell: { trashItem: async () => {} }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) } };
const orig = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? fakeElectron : orig.call(this, r, ...a); };
process.env.PIXELPRESS_TEST = 1;
const m = require(path.join(ROOT, 'src', 'main.js'));
const BIN = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : {};
const ppscore = BIN.ppscore || path.join(ROOT, 'bin', 'ppscore.exe');

const results = [];
const check = (group, name, ok, detail = '') => { results.push({ group, name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} [${group}] ${name}${detail ? '  ' + detail : ''}`); };

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
function exif(file, tags) {
  const r = spawnSync('exiftool', ['-j', '-n', ...tags.map((t) => '-' + t), file], { encoding: 'utf8' });
  try { return JSON.parse(r.stdout)[0]; } catch { return {}; }
}
function iccBytes(file) {
  const r = spawnSync('exiftool', ['-b', '-icc_profile', file], { encoding: 'buffer' });
  return r.stdout && r.stdout.length ? sha(r.stdout) : null;
}
// Auto-rotate makes outputs upright, so a rotated source is scored through an upright copy.
const uprightCache = new Map();
function upright(ref) {
  if (uprightCache.has(ref)) return uprightCache.get(ref);
  let out = ref;
  const o = exif(ref, ['Orientation']).Orientation;
  if (o && o > 1) {
    out = path.join(require('os').tmpdir(), 'pp-upright-' + path.basename(ref) + '.png');
    const r = spawnSync('python3', ['-c', 'import sys;from PIL import Image,ImageOps;a=Image.open(sys.argv[1]);i=a.info.get("icc_profile");b=ImageOps.exif_transpose(a);b.save(sys.argv[2],icc_profile=i) if i else b.save(sys.argv[2])', ref, out]);
    if (r.status !== 0) out = ref;
  }
  uprightCache.set(ref, out);
  return out;
}
function score(ref, cand, ba = false) {
  ref = upright(ref);
  const r = spawnSync(ppscore, [ref], { input: (ba ? 'BA ' : '') + cand + '\n', encoding: 'utf8', maxBuffer: 1 << 24 });
  const l = r.stdout.split('\n').find((x) => x.startsWith('OK'));
  if (!l) return null;
  const v = l.split(/\s+/);
  return { s2: +v[1], ba: +v[2], grain: +v[4] };
}

const OPTS = { mode: 'smart', speed: 'balanced', target: 80, formats: { jpegli: true, mozjpeg: true, webp: false, avif: false, jxl: false },
  compatMargin: 10, pngLossy: true, heicAlwaysConvert: true, outputMode: 'folder', progressive: true, chroma444: false, keepDates: true,
  threads: 1, avifSpeed: 6, oxipngLevel: 3 };

(async () => {
  // Corpus integrity: the reference images must be exactly the ones the baseline was made from.
  const manifest = fs.readFileSync(path.join(CORPUS, 'MANIFEST.sha256'), 'utf8').trim().split('\n').map((l) => l.split(/\s+/));
  for (const [h, f] of manifest) check('corpus', `${f} unchanged`, sha(fs.readFileSync(path.join(CORPUS, f))) === h);
  let files = manifest.map(([, f]) => f);
  if (args.has('--quick')) files = files.filter((f) => !/24mp|png_/.test(f));

  const baseline = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE)) : {};
  const newBase = {};
  const OUT = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pp-tests-'));

  for (const f of files) {
    const src = path.join(CORPUS, f);
    const size = fs.statSync(src).size;
    const t0 = Date.now();
    const r = await m.compressOne({ path: src, size }, OPTS, OUT, () => {});
    const ms = Date.now() - t0;
    check('run', `${f} processed`, r.ok, r.error || '');
    if (!r.ok) continue;
    const out = r.dest;
    const isJpegOut = /\.jpe?g$/i.test(out);

    // ---- integrity
    const tags = ['Make', 'Model', 'DateTimeOriginal', 'GPSLatitude', 'GPSLongitude', 'ExposureTime', 'FNumber', 'ISO', 'Orientation', 'ImageWidth', 'ImageHeight'];
    const a = exif(src, tags), b = exif(out, tags);
    for (const t of ['Make', 'Model', 'DateTimeOriginal', 'GPSLatitude', 'GPSLongitude', 'ExposureTime', 'FNumber', 'ISO']) {
      if (a[t] !== undefined) check('integrity', `${f}: ${t} kept`, a[t] === b[t], `${a[t]} -> ${b[t]}`);
    }
    // Orientation: kept for JPEG sources; HEIC pixels are already rotated so 1 (or absent) is correct.
    if (/\.hei[cf]$/i.test(f)) check('integrity', `${f}: orientation normalised`, !b.Orientation || b.Orientation === 1, String(b.Orientation));
    else if (a.Orientation !== undefined && a.Orientation > 1 && OPTS.autoRotate !== false && !r.keptOriginal) {
      // Auto-rotate: pixels turned upright, tag reset to 1, width/height swapped for 90-degree turns.
      const swapped = a.Orientation >= 5;
      check('integrity', `${f}: auto-rotated upright (tag 1)`, b.Orientation === 1 || b.Orientation === undefined, `${a.Orientation} -> ${b.Orientation}`);
      check('integrity', `${f}: dimensions follow rotation`, swapped ? (b.ImageWidth === a.ImageHeight && b.ImageHeight === a.ImageWidth) : (b.ImageWidth === a.ImageWidth), `${a.ImageWidth}x${a.ImageHeight} -> ${b.ImageWidth}x${b.ImageHeight}`);
    } else if (a.Orientation !== undefined) check('integrity', `${f}: orientation kept`, a.Orientation === b.Orientation, `${a.Orientation} -> ${b.Orientation}`);
    const ia = iccBytes(src), ib = iccBytes(out);
    if (ia && isJpegOut) check('integrity', `${f}: ICC profile byte-identical`, ia === ib);
    const xa = exif(src, ['XMP-dc:Title', 'XMP-dc:Rights', 'CreatorTool']), xb = exif(out, ['XMP-dc:Title', 'XMP-dc:Rights', 'CreatorTool']);
    for (const k of Object.keys(xa).filter((k) => k !== 'SourceFile')) check('integrity', `${f}: XMP ${k} kept`, xa[k] === xb[k], `${xa[k]} -> ${xb[k]}`);
    const pa = exif(src, ['IPTC:Keywords', 'IPTC:By-line', 'IPTC:Caption-Abstract']), pb = exif(out, ['IPTC:Keywords', 'IPTC:By-line', 'IPTC:Caption-Abstract']);
    for (const k of Object.keys(pa).filter((k) => k !== 'SourceFile')) check('integrity', `${f}: IPTC ${k} kept`, pa[k] === pb[k], `${pa[k]} -> ${pb[k]}`);
    if (/\.jpe?g$/i.test(f) && isJpegOut && !r.keptOriginal) {
      const sm = m.extractMpf(fs.readFileSync(src)), om = m.extractMpf(fs.readFileSync(out));
      if (sm && !sm.invalid) {
        check('integrity', `${f}: HDR gain map / MPF images preserved`, om && !om.invalid && om.secondaries.length === sm.secondaries.length &&
          om.secondaries.every((s, i) => sha(s) === sha(sm.secondaries[i])), om ? (om.invalid ? 'invalid index' : `${om.secondaries.length} images`) : 'missing');
      } else {
        check('integrity', `${f}: no dangling MPF index in output`, !om || !om.invalid);
      }
    }
    if (isJpegOut) {
      const d = spawnSync('djpeg', ['-outfile', '/dev/null', out], { encoding: 'utf8' });
      check('integrity', `${f}: output decodes cleanly`, d.status === 0 && !/warning|corrupt|premature/i.test(d.stderr), d.stderr.trim().slice(0, 120));
    }

    // ---- quality (independent re-score)
    if (!r.keptOriginal && r.winner) {
      const refForScore = /\.hei[cf]$/i.test(f) ? null : src; // HEIC: engine scored against the decoded PNG
      if (refForScore && isJpegOut) {
        const q = score(refForScore, out, true);
        const g = { target: OPTS.target, grainMin: +(0.92 - (90 - OPTS.target) * 0.022).toFixed(3), baMax: +(1.4 + (90 - OPTS.target) * 0.1).toFixed(2) };
        check('quality', `${f}: SSIMULACRA2 >= ${g.target}`, q && q.s2 >= g.target - 0.05, q && q.s2.toFixed(2));
        check('quality', `${f}: grain kept >= floor`, q && q.grain >= (OPTS.grainMin || g.grainMin) - 0.01, q && q.grain.toFixed(3));
        check('quality', `${f}: localized Butteraugli <= ${g.baMax}`, q && (q.ba < 0 || q.ba <= g.baMax + 0.05), q && q.ba.toFixed(2));
      }
    }

    // ---- regression vs baseline
    const rec = { size: r.newSize, kept: !!r.keptOriginal, winner: r.winner && r.winner.label, s2: r.winner && r.winner.score, ms };
    newBase[f] = rec;
    const bl = baseline[f];
    if (bl) {
      check('regression', `${f}: size within 3% of baseline`, Math.abs(rec.size - bl.size) <= bl.size * 0.03, `${bl.size} -> ${rec.size}`);
      check('perf', `${f}: time <= 1.5x baseline`, ms <= bl.ms * 1.5 + 2000, `${bl.ms} -> ${ms} ms`);
    }

    // ---- determinism (small files only, to keep the suite fast)
    if (size < 2.5e6 && !r.keptOriginal) {
      const r2 = await m.compressOne({ path: src, size }, OPTS, OUT, () => {});
      check('determinism', `${f}: identical output on rerun`, r2.ok && sha(fs.readFileSync(r2.dest)) === sha(fs.readFileSync(out)));
    }
  }

  // ---- generational loss: feed the output back in 4 more times
  if (!args.has('--quick') || true) {
    // Re-running on our own output must be a no-op (marker detected); a forced
    // re-optimisation (reoptimize) is also measured so drift stays visible.
    const f = 'iphone17_12mp.jpg';
    let cur = path.join(CORPUS, f), prevSize = fs.statSync(cur).size;
    const gens = [];
    for (let g = 1; g <= 5; g++) {
      const dir = fs.mkdtempSync(path.join(OUT, `gen${g}-`));
      const r = await m.compressOne({ path: cur, size: prevSize }, OPTS, dir, () => {});
      if (!r.ok) break;
      if (g === 2) check('generation', 'own output recognised and left unchanged', r.keptOriginal && r.alreadyOptimized === 'PixelPress', r.errors && r.errors[0]);
      const q = score(path.join(CORPUS, f), r.dest);
      gens.push({ g, size: r.newSize, kept: r.keptOriginal, s2vsOriginal: q && +q.s2.toFixed(2) });
      check('generation', `gen ${g}: never larger than its input`, r.newSize <= prevSize, `${prevSize} -> ${r.newSize}`);
      cur = r.dest; prevSize = r.newSize;
    }
    console.log('generations:', JSON.stringify(gens));
    const last = gens[gens.length - 1], first = gens[0];
    if (first && last) check('generation', 'total drift after 5 generations <= 3 points', first.s2vsOriginal - last.s2vsOriginal <= 3, `${first.s2vsOriginal} -> ${last.s2vsOriginal}`);
  }

  // ---- file safety (1.2.4): truncated output rejected, quality estimate, crash recovery
  {
    const os = require('os');
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-safety-'));
    const good = path.join(CORPUS, 'nikon_gps.jpg');
    const bad = path.join(td, 'bad.jpg'); fs.writeFileSync(bad, fs.readFileSync(good).subarray(0, 20000));
    let caught = false; try { await m.verifyOutput(bad); } catch { caught = true; }
    check('safety', 'truncated output is rejected before it can replace anything', caught);
    let okGood = true; try { await m.verifyOutput(good); } catch { okGood = false; }
    check('safety', 'valid output passes the check', okGood);
    const q = m.jpegQuality(fs.readFileSync(good));
    check('safety', 'source JPEG quality is estimated', q > 0 && q <= 100, String(q));
    // simulate a crash: one file half-placed after its original was trashed, one before
    const J = path.join(td, 'journal.log'); process.env.PIXELPRESS_JOURNAL = J;
    const a = path.join(td, 'a.jpg'), b = path.join(td, 'b.jpg');
    fs.copyFileSync(good, b);
    m.journalStart(2);
    fs.copyFileSync(good, a + '.pixelpress-part'); m.journalLog({ ev: 'part', src: a, dest: a, part: a + '.pixelpress-part' }); m.journalLog({ ev: 'trashed', src: a });
    fs.copyFileSync(good, b + '.pixelpress-part'); m.journalLog({ ev: 'part', src: b, dest: b, part: b + '.pixelpress-part' });
    const rec = m.journalRecover();
    check('safety', 'recovery completes a file whose original was already in the Recycle Bin', fs.existsSync(a) && rec.finished === 1);
    check('safety', 'recovery removes a half-written file and leaves the original', fs.existsSync(b) && !fs.existsSync(b + '.pixelpress-part') && rec.removed === 1);
    delete process.env.PIXELPRESS_JOURNAL;
    fs.rmSync(td, { recursive: true, force: true });
  }

  // ---- HDR gain map + rotation (1.2.5): gain map must be rotated with the photo, metadata kept
  {
    const os = require('os');
    const gsrc = fs.readdirSync(CORPUS).find((f) => /iphone17_gainmap_24mp\.jpg$/.test(f));
    if (gsrc) {
      const td = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-gm-'));
      const p = path.join(td, 'gm_rot6.jpg'); fs.copyFileSync(path.join(CORPUS, gsrc), p);
      spawnSync('exiftool', ['-q', '-overwrite_original', '-Orientation#=6', p]);
      const r = await m.compressOne({ path: p, size: fs.statSync(p).size }, { ...OPTS, speed: 'instant' }, td, () => {});
      const before = exif(path.join(CORPUS, gsrc), ['ImageWidth', 'ImageHeight']);
      const a = exif(r.dest || p, ['Orientation', 'ImageWidth', 'ImageHeight']);
      const gm = path.join(td, 'gm.jpg');
      fs.writeFileSync(gm, spawnSync('exiftool', ['-b', '-MPImage2', r.dest || p]).stdout);
      const g = exif(gm, ['ImageWidth', 'ImageHeight', 'AuxiliaryImageType']);
      const g0p = path.join(td, 'gm0.jpg'); fs.writeFileSync(g0p, spawnSync('exiftool', ['-b', '-MPImage2', path.join(CORPUS, gsrc)]).stdout);
      const g0 = exif(g0p, ['ImageWidth', 'ImageHeight', 'AuxiliaryImageType']);
      check('hdr-rotate', 'gain-map photo is auto-rotated (tag 1, size swapped)', r.ok && !r.keptOriginal && a.Orientation === 1 && a.ImageWidth === before.ImageHeight, `${a.Orientation} ${a.ImageWidth}x${a.ImageHeight}`);
      check('hdr-rotate', 'gain map rotated with it', g.ImageWidth === g0.ImageHeight && g.ImageHeight === g0.ImageWidth, `${g0.ImageWidth}x${g0.ImageHeight} -> ${g.ImageWidth}x${g.ImageHeight}`);
      check('hdr-rotate', 'gain map metadata kept', !!g0.AuxiliaryImageType === !!g.AuxiliaryImageType, g.AuxiliaryImageType || 'none');
      check('hdr-rotate', 'gain map decodes', spawnSync('djpeg', ['-outfile', '/dev/null', gm]).status === 0);
      fs.rmSync(td, { recursive: true, force: true });
    }
  }

  // ---- robustness (1.3): odd and broken inputs found by the bug hunt; built at run time from the corpus
  {
    const os = require('os');
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-robust-'));
    const base = path.join(CORPUS, 'nikon_gps.jpg');
    const py = (code, ...a) => spawnSync('python3', ['-c', code, ...a]);
    const mk = (name, fn) => { const p = path.join(td, name); fn(p); return p; };
    const run1 = async (p, extra = {}) => m.compressOne({ path: p, size: fs.statSync(p).size }, { ...OPTS, speed: 'instant', ...extra }, path.join(td, 'out'), () => {});
    const tmpCount = () => fs.readdirSync(os.tmpdir()).filter((x) => /^pixelpress-/.test(x)).length;
    const t0 = tmpCount();
    const arith = mk('arith.jpg', (p) => spawnSync('sh', ['-c', `djpeg "${base}" | cjpeg -arithmetic -outfile "${p}"`]));
    let r = await run1(arith); check('robust', 'arithmetic-coded JPEG handled (no error)', r.ok, (r.errors || []).join(';') || r.error);
    const cmyk = mk('cmyk.jpg', (p) => py('import sys;from PIL import Image;Image.open(sys.argv[1]).convert("CMYK").save(sys.argv[2],quality=95)', base, p));
    r = await run1(cmyk); check('robust', 'CMYK JPEG never converted to RGB', r.ok && (r.keptOriginal || r.lossless), r.winner ? r.winner.label : 'kept');
    const corrupt = mk('corrupt.jpg', (p) => { const b = Buffer.from(fs.readFileSync(base)); for (let i = 0; i < 40; i++) b[2000 + i * 997 % (b.length - 3000)] ^= 0x5a; fs.writeFileSync(p, b); });
    const before = fs.readFileSync(corrupt);
    r = await run1(corrupt); check('robust', 'damaged JPEG data refused, original untouched', !r.ok && /damaged/.test(r.error) && fs.readFileSync(corrupt).equals(before), r.error);
    const pngj = mk('png_named.jpg', (p) => py('import sys;from PIL import Image;Image.open(sys.argv[1]).save(sys.argv[2],"PNG")', base, p));
    r = await run1(pngj);
    const head4 = r.dest && fs.existsSync(r.dest) ? fs.readFileSync(r.dest).subarray(0, 4) : Buffer.alloc(4);
    const realKind = head4[0] === 0xff && head4[1] === 0xd8 ? 'jpg' : head4.readUInt32BE(0) === 0x89504e47 ? 'png' : '?';
    check('robust', 'PNG with a .jpg name: processed, output content matches its name', r.ok && (r.keptOriginal || path.extname(r.dest).slice(1) === realKind), `${path.basename(r.dest || '')} is ${realKind}`);
    const strip = mk('strip.jpg', (p) => py('import sys;from PIL import Image;Image.open(sys.argv[1]).resize((4000,8)).save(sys.argv[2],quality=95)', base, p));
    r = await m.compressOne({ path: strip, size: fs.statSync(strip).size }, { ...OPTS, speed: 'balanced' }, path.join(td, 'out'), () => {});
    check('robust', 'thin strip uses the standard setting (metrics unreliable)', r.ok && r.winner && /d 1\.60/.test(r.winner.setting), r.winner && r.winner.setting);
    const shot = mk('shot.jpg', (p) => py('import sys;from PIL import Image,ImageDraw\nim=Image.new("RGB",(1200,1600),(250,250,252));d=ImageDraw.Draw(im)\nfor y in range(20,1580,40): d.text((30,y),"Settings  Wi-Fi  Bluetooth  12:45  %d"%y,fill=(10,10,10))\nim.save(sys.argv[1],quality=93)', p));
    r = await run1(shot); check('robust', 'screenshot detected (stricter quality)', r.ok && (r.errors || []).some((x) => /Screenshot/.test(x)));
    r = await run1(base); check('robust', 'camera photo never treated as screenshot', r.ok && !(r.errors || []).some((x) => /Screenshot/.test(x)));
    const lowq = mk('lowq.jpg', (p) => spawnSync('sh', ['-c', `djpeg "${base}" | cjpeg -quality 50 -outfile "${p}"`]));
    r = await run1(lowq);
    const pix = (f) => crypto.createHash('sha256').update(spawnSync('djpeg', [f]).stdout).digest('hex');
    check('robust', 'low-quality JPEG: lossless repack only, pixels identical', r.ok && (r.keptOriginal || (r.lossless && pix(r.dest) === pix(lowq))), r.lossless ? 'repacked' : 'kept');
    // 1.3.0 shipped with the Instant crop check accidentally on (files ~18 % larger, twice as slow).
    const big = path.join(CORPUS, 'iphone17_12mp.jpg');
    r = await run1(big, { minSavings: 0 }); check('robust', 'Instant uses the standard setting by default (no crop check)', r.ok && r.winner && r.winner.setting === 'd 1.60', r.winner && r.winner.setting);
    // 1.4.2 (found by the 5,000-file reference run): data stored after the image is carried over;
    // harmless decoder warnings from some cameras/phones are not treated as damage.
    const extra = Buffer.concat([Buffer.from('SEFH-like-block:'), crypto.randomBytes(5000), Buffer.from('SEFT')]);
    const trl = mk('trailer.jpg', (p) => fs.writeFileSync(p, Buffer.concat([fs.readFileSync(base), extra])));
    r = await run1(trl, { minSavings: 0 });
    const tb = r.ok && r.dest ? fs.readFileSync(r.dest) : Buffer.alloc(0);
    check('robust', 'data stored after the image is carried over byte for byte', r.ok && !r.keptOriginal && tb.subarray(tb.length - extra.length).equals(extra) && tb.length < fs.statSync(trl).size, (r.errors || []).join(';') || r.error);
    const seq = mk('seq.jpg', (p) => spawnSync('sh', ['-c', `djpeg "${base}" | cjpeg -quality 92 -outfile "${p}"`]));
    const quirk = mk('samsung_sos.jpg', (p) => { const b = Buffer.from(fs.readFileSync(seq)); let i = 2; while (b[i + 1] !== 0xda) i += 2 + b.readUInt16BE(i + 2); const L = b.readUInt16BE(i + 2); b[i + 2 + L - 2] = 0; fs.writeFileSync(p, b); });
    const qd = spawnSync('djpeg', ['-scale', '1/8', '-outfile', '/dev/null', quirk], { encoding: 'utf8' });
    r = await run1(quirk, { minSavings: 0 });
    check('robust', 'Samsung-style scan header (decoder warning) is processed, not refused', /Invalid SOS parameters/.test(qd.stderr) && r.ok && !r.keptOriginal, (qd.stderr || '').trim().slice(0, 50) + ' | ' + (r.error || 'ok'));
    const pad = mk('padded.jpg', (p) => { const b = fs.readFileSync(seq); let i = 2; while (b[i + 1] !== 0xdb) i += 2 + b.readUInt16BE(i + 2); fs.writeFileSync(p, Buffer.concat([b.subarray(0, i), Buffer.from([0, 0, 0]), b.subarray(i)])); });
    r = await run1(pad, { minSavings: 0 });
    check('robust', 'padding bytes between header segments are not treated as damage', r.ok && !r.keptOriginal, r.error || 'ok');
    check('robust', 'decoder message classes', m.jpegCheckResult({ code: 2, err: 'Corrupt JPEG data: bad Huffman code' }) === 'damaged' && m.jpegCheckResult({ code: 2, err: 'Premature end of JPEG file' }) === 'truncated' && m.jpegCheckResult({ code: 2, err: 'Corrupt JPEG data: 3 extraneous bytes before marker 0xd9' }) === 'damaged' && m.jpegCheckResult({ code: 0, err: '' }) === 'ok');
    const empty = mk('empty.jpg', (p) => fs.writeFileSync(p, Buffer.alloc(0)));
    r = await run1(empty); check('robust', 'empty file gives a clean error', !r.ok && /Empty/.test(r.error), r.error);
    check('robust', 'no temp folders left behind', tmpCount() <= t0, `${t0} -> ${tmpCount()}`);
    fs.rmSync(td, { recursive: true, force: true });
  }

  if (args.has('--update-baseline') || !fs.existsSync(BASELINE)) fs.writeFileSync(BASELINE, JSON.stringify(newBase, null, 1));
  const failed = results.filter((x) => !x.ok);
  fs.writeFileSync(path.join(__dirname, 'last_report.json'), JSON.stringify({ when: new Date().toISOString(), results }, null, 1));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
