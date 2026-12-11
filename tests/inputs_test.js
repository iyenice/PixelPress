// Tests for the 1.2 input features: resize, metadata policy, WebP and TIFF input.
// Part A needs nothing but Node. Part B runs the real engine on generated pictures and needs the
// encoder binaries (bin/ on Windows, or PIXELPRESS_BINMAP elsewhere); it is skipped without them.
// Run: node tests/inputs_test.js
'use strict';
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const fakeElectron = {
  app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {}, getVersion: () => '0', getPath: () => os.tmpdir() },
  BrowserWindow: function () {}, ipcMain: { handle() {} }, dialog: {},
  shell: { trashItem: async (p) => { fs.renameSync(p, p + '.trashed'); } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
};
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? fakeElectron : origLoad.call(this, req, ...rest); };
process.env.PIXELPRESS_TEST = '1';

const m = require(path.join(ROOT, 'src', 'main.js'));
const I = require(path.join(ROOT, 'src', 'engine', 'inputs.js'));
const M = require(path.join(ROOT, 'src', 'engine', 'media.js'));
const R = require(path.join(ROOT, 'src', 'engine', 'runtime.js'));
const H = require(path.join(ROOT, 'src', 'heic.js'));

let pass = 0, fail = 0, skipped = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`); };
const skip = (name, why) => { skipped++; console.log(`SKIP ${name}  (${why})`); };

// ---- builders -------------------------------------------------------------------------------
/** Little-endian EXIF: Make, Orientation, an Exif directory with pixel size, and a GPS directory. */
function buildExif({ orientation = 1, gps = true, w = 1600, h = 1200 } = {}) {
  const make = Buffer.from('TestCam\0', 'latin1');
  const n0 = 3 + (gps ? 1 : 0);
  const ifd0 = 8, ifd0End = ifd0 + 2 + n0 * 12 + 4;
  const makeAt = ifd0End, exifAt = makeAt + make.length, exifEnd = exifAt + 2 + 2 * 12 + 4;
  const gpsAt = exifEnd, gpsEnd = gpsAt + 2 + 4 * 12 + 4, latAt = gpsEnd, lonAt = latAt + 24;
  const b = Buffer.alloc(gps ? lonAt + 24 : exifEnd);
  b.write('II', 0, 'latin1'); b.writeUInt16LE(42, 2); b.writeUInt32LE(ifd0, 4);
  let e = ifd0; b.writeUInt16LE(n0, e); e += 2;
  const ent = (tag, type, count, val) => { b.writeUInt16LE(tag, e); b.writeUInt16LE(type, e + 2); b.writeUInt32LE(count, e + 4); if (type === 3) b.writeUInt16LE(val, e + 8); else b.writeUInt32LE(val, e + 8); e += 12; };
  ent(0x010f, 2, make.length, makeAt); ent(0x0112, 3, 1, orientation); ent(0x8769, 4, 1, exifAt);
  if (gps) ent(0x8825, 4, 1, gpsAt);
  b.writeUInt32LE(0, e); make.copy(b, makeAt);
  e = exifAt; b.writeUInt16LE(2, e); e += 2; ent(0xa002, 4, 1, w); ent(0xa003, 4, 1, h); b.writeUInt32LE(0, e);
  if (gps) {
    e = gpsAt; b.writeUInt16LE(4, e); e += 2;
    ent(1, 2, 2, 0x004e); ent(2, 5, 3, latAt); ent(3, 2, 2, 0x0045); ent(4, 5, 3, lonAt); b.writeUInt32LE(0, e);
    const rat = (at, d, mi, s) => { [[d, 1], [mi, 1], [s, 100]].forEach(([a, q], k) => { b.writeUInt32LE(a, at + k * 8); b.writeUInt32LE(q, at + k * 8 + 4); }); };
    rat(latAt, 41, 4, 1446); rat(lonAt, 29, 1, 3996);
  }
  return b;
}
const XMP = Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
  + '<rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" '
  + 'exif:GPSLatitude="41,4.241N" exif:GPSLongitude="29,1.666E" photoshop:City="Testville" dc:format="image/jpeg">'
  + '<exif:GPSAltitude>140/1</exif:GPSAltitude><dc:title>keep this title</dc:title></rdf:Description></rdf:RDF></x:xmpmeta>', 'latin1');
function iptcBody() {
  const ds = (n, txt) => { const t = Buffer.from(txt, 'latin1'); const h = Buffer.from([0x1c, 2, n, 0, 0]); h.writeUInt16BE(t.length, 3); return Buffer.concat([h, t]); };
  const data = Buffer.concat([ds(90, 'Testville'), ds(25, 'keepkeyword'), ds(101, 'Testland')]);
  const head = Buffer.from([0x38, 0x42, 0x49, 0x4d, 0x04, 0x04, 0, 0, 0, 0, 0, 0]); head.writeUInt32BE(data.length, 8);
  return Buffer.concat([head, data, ...(data.length & 1 ? [Buffer.from([0])] : [])]);
}
/** A detailed synthetic photo: gradients plus fixed pseudo-random texture. */
function picture(w, h, c = 3) {
  const d = Buffer.alloc(w * h * c); let s = 12345;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff; const nz = (s >> 16) % 40;
    const p = (y * w + x) * c;
    const v = [(x * 255 / w + nz) | 0, (y * 255 / h + nz) | 0, (((x + y) * 255) / (w + h) + 128 * Math.sin(x / 37) * Math.cos(y / 29)) | 0];
    for (let k = 0; k < c; k++) d[p + k] = Math.max(0, Math.min(255, c === 1 ? v[0] : v[k]));
  }
  return d;
}

// ---- Part A: pure logic --------------------------------------------------------------------
function partA() {
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check('resize: long edge', eq(I.resizeTarget(4000, 3000, 'long:2048'), { w: 2048, h: 1536 }));
  check('resize: portrait long edge', eq(I.resizeTarget(3000, 4000, { mode: 'long', value: 2000 }), { w: 1500, h: 2000 }));
  check('resize: width / height / percent / megapixels', eq(I.resizeTarget(4000, 3000, 'width:1000'), { w: 1000, h: 750 }) && eq(I.resizeTarget(4000, 3000, 'height:1500'), { w: 2000, h: 1500 })
    && eq(I.resizeTarget(4000, 3000, 'percent:25'), { w: 1000, h: 750 }) && eq(I.resizeTarget(4000, 3000, 'mp:3'), { w: 2000, h: 1500 }));
  check('resize: never enlarges, bad input ignored', I.resizeTarget(800, 600, 'long:2048') === null && I.resizeTarget(800, 600, 'percent:100') === null
    && I.resizeTarget(800, 600, 'banana') === null && I.resizeTarget(800, 600, { mode: 'long', value: -5 }) === null && I.resizeTarget(800, 600, null) === null);

  // resampler: flat colour stays flat, size is exact, a hard edge stays an edge, alpha handled
  const flat = Buffer.alloc(200 * 100 * 3, 117), small = I.resampleSync(flat, 200, 100, 3, 50, 25);
  check('resample: exact size, flat area unchanged', small.length === 50 * 25 * 3 && small.every((v) => v === 117));
  const edge = Buffer.alloc(400 * 4 * 1); for (let y = 0; y < 4; y++) for (let x = 200; x < 400; x++) edge[y * 400 + x] = 255;
  const e2 = I.resampleSync(edge, 400, 4, 1, 100, 1);
  check('resample: edge stays in place (grey, 1 channel)', e2[10] === 0 && e2[90] === 255 && e2[45] < 20 && e2[54] > 235, `${e2[45]},${e2[49]},${e2[50]},${e2[54]}`);
  const rgba = Buffer.alloc(8 * 8 * 4); for (let i = 0; i < 64; i++) { rgba[i * 4] = 255; rgba[i * 4 + 3] = i % 8 < 4 ? 255 : 0; }
  const a2 = I.resampleSync(rgba, 8, 8, 4, 4, 4);
  check('resample: transparent pixels do not darken colour', a2[0] === 255 && a2[3] === 255 && a2[3 * 4 + 3] === 0, `${a2[0]},${a2[3]},${a2[4 + 0]},${a2[4 + 3]}`);

  // metadata policy
  const exif = buildExif();
  const g = I.stripGpsTiff(exif);
  const has = (buf, tag) => { const ifd = buf.readUInt32LE(4), n = buf.readUInt16LE(ifd); for (let k = 0; k < n; k++) if (buf.readUInt16LE(ifd + 2 + k * 12) === tag) return true; return false; };
  check('location: GPS entry removed from EXIF, other tags stay', g.changed && !has(g.tiff, 0x8825) && has(g.tiff, 0x010f) && has(g.tiff, 0x0112) && has(g.tiff, 0x8769) && g.tiff.length === exif.length);
  const lat = Buffer.alloc(8); lat.writeUInt32LE(41, 0); lat.writeUInt32LE(1, 4);
  check('location: coordinate values are wiped, not just unlinked', exif.includes(lat) && !g.tiff.includes(lat));
  check('location: EXIF without GPS is left alone', I.stripGpsTiff(buildExif({ gps: false })).changed === false);
  const x = I.stripGpsXmp(XMP), xs = x.xmp.toString('latin1');
  check('location: XMP GPS and place names blanked, same length, rest kept', x.changed && x.xmp.length === XMP.length && !/GPS|Testville/.test(xs) && /keep this title/.test(xs) && /dc:format/.test(xs));
  const ip = I.stripIptcPlaces(iptcBody()), ips = ip.body.toString('latin1');
  check('location: IPTC city and country removed, keyword kept', ip.changed && !/Testville|Testland/.test(ips) && /keepkeyword/.test(ips));
  const segs = [I.exifSegOf(exif), I.xmpSegOf(XMP), ...M.iccSegments(Buffer.alloc(300, 7))];
  const none = I.applyMetaPolicy(segs, 'none'), loc = I.applyMetaPolicy(segs, 'no-location'), all = I.applyMetaPolicy(segs, 'all');
  check('policy: none keeps only the colour profile', none.changed && none.segs.length === 1 && M.segIs(none.segs[0], 0xe2, 'ICC_PROFILE'));
  check('policy: no-location keeps every block', loc.changed && loc.segs.length === 3);
  check('policy: all changes nothing', !all.changed && all.segs === segs);
  check('policy: unknown value means keep all', I.metaPolicy({ metadata: 'whatever' }) === 'all' && I.metaPolicy({}) === 'all' && I.metaPolicy({ metadata: 'none' }) === 'none');
  const me = I.minimalExifTiff(6);
  check('orientation-only EXIF is valid and says 6', M.jpegOrientation(Buffer.concat([Buffer.from([0xff, 0xd8]), I.exifSegOf(me).buf, Buffer.from([0xff, 0xda, 0, 2])])) === 6);
  const sd = I.exifSetDimsTiff(exif, 800, 600);
  check('resize: EXIF pixel size updated', sd.readUInt32LE(sd.readUInt32LE(sd.readUInt32LE(4) + 2 + 2 * 12 + 8) + 2 + 8) === 800);

  // sniffing and headers
  const riff = (chunks) => { const body = Buffer.concat(chunks.map(([id, d]) => { const h = Buffer.alloc(8); h.write(id, 0, 'latin1'); h.writeUInt32LE(d.length, 4); return Buffer.concat([h, d, ...(d.length & 1 ? [Buffer.from([0])] : [])]); })); const h = Buffer.alloc(12); h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(body.length + 4, 4); h.write('WEBP', 8, 'latin1'); return Buffer.concat([h, body]); };
  const vp8x = Buffer.alloc(10); vp8x.writeUIntLE(1599, 4, 3); vp8x.writeUIntLE(1199, 7, 3);
  const wb = riff([['VP8X', vp8x], ['ICCP', Buffer.alloc(5, 1)], ['EXIF', exif]]);
  check('sniff: WebP and TIFF recognised', M.sniff(wb) === 'webp' && M.sniff(Buffer.concat([Buffer.from('II*\0', 'latin1'), Buffer.alloc(20)])) === 'tiff' && M.sniff(Buffer.concat([Buffer.from('MM\0*', 'latin1'), Buffer.alloc(20)])) === 'tiff');
  check('WebP: size and chunks read from the header', eq(I.webpDims(wb), { w: 1600, h: 1200 }) && I.riffChunks(wb).EXIF.length === exif.length && eq(I.foreignDims(wb), { w: 1600, h: 1200 }));
  check('input list includes the new types', M.INPUT_EXT.has('.webp') && M.INPUT_EXT.has('.tif') && M.INPUT_EXT.has('.tiff'));
  const cli = m.parseCli(['a.jpg', '--resize', 'long:2048', '--metadata', 'no-location']);
  check('command line: --resize and --metadata parsed', eq(cli.opts.resize, { mode: 'long', value: 2048 }) && cli.opts.metadata === 'no-location');
  let threw = 0; for (const bad of [['a.jpg', '--resize', 'big'], ['a.jpg', '--metadata', 'some'], ['a.jpg', '--resize']]) { try { m.parseCli(bad); } catch { threw++; } }
  check('command line: bad values rejected', threw === 3);
}

// ---- Part B: the real engine ---------------------------------------------------------------
const BIN = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : null;
const haveBins = ['cjpegli', 'djpeg', 'jpegtran', 'dwebp', 'cwebp'].every((n) => (BIN ? BIN[n] && fs.existsSync(BIN[n]) : R.hasBin && R.hasBin(n)));
const tool = (n) => (BIN ? BIN[n] : R.exe(n));
const OPTS = (x = {}) => ({ mode: 'smart', speed: 'instant', target: 80, formats: { jpegli: true, mozjpeg: true }, compatMargin: 10, autoRotate: true, keepDates: true,
  threads: 2, oxipngLevel: 2, outputMode: 'folder', progressive: true, minSavings: 5, skipBelowQuality: 75, ...x });
async function batch(files, opts, out) {
  const res = {};
  await m.runBatch(files.map((p) => ({ path: p, size: fs.statSync(p).size, rel: '' })), opts, out, (d) => { if (d.status === 'done' || d.status === 'error') res[d.idx] = d; });
  return files.map((_, i) => res[i]);
}
const read = (f) => fs.readFileSync(f);
const metaOf = (f) => { const b = read(f); return { segs: M.metaSegmentsFromJpeg(b) || [], dims: M.imageDims(b), o: M.jpegOrientation(b), raw: b }; };
const hasExif = (s) => s.some((x) => M.segIs(x, 0xe1, 'Exif\0'));
const hasGps = (s) => { const e = s.find((x) => M.segIs(x, 0xe1, 'Exif\0')); return !!e && I.stripGpsTiff(e.buf.subarray(10)).changed; };

async function partB() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-inputs-'));
  try {
    const W = 1600, Ht = 1200, px = picture(W, Ht);
    fs.writeFileSync(path.join(dir, 'p.png'), H.encodePNGraw(W, Ht, 3, px, null, 1));
    const enc = (out, q) => spawnSync(tool('cjpegli'), ['p.png', out, '-q', String(q)], { cwd: dir });
    enc('core.jpg', 92);
    const core = read(path.join(dir, 'core.jpg'));
    const withMeta = (o) => I.rewriteJpegMeta(core, [I.exifSegOf(buildExif({ orientation: o })), I.xmpSegOf(XMP)]);
    const src = path.join(dir, 'photo.jpg'), side = path.join(dir, 'side.jpg');
    fs.writeFileSync(src, withMeta(1)); fs.writeFileSync(side, withMeta(6));
    check('test photo carries GPS before processing', hasGps(metaOf(src).segs) && /Testville/.test(read(src).toString('latin1')));

    // resize
    let out = path.join(dir, 'o1'); let [r, r2] = await batch([src, side], OPTS({ resize: { mode: 'long', value: 800 } }), out);
    let a = metaOf(r.dest), b = metaOf(r2.dest);
    check('resize: landscape photo is 800 x 600 and keeps its camera data', r.status === 'done' && a.dims.w === 800 && a.dims.h === 600 && hasExif(a.segs) && /TestCam/.test(a.raw.toString('latin1')), JSON.stringify(a.dims));
    check('resize: sideways photo is turned upright and its long edge is 800', r2.status === 'done' && b.dims.w === 600 && b.dims.h === 800 && b.o === 1, JSON.stringify(b.dims) + ' o=' + b.o);
    check('resize: result is noted on the row', (r.errors || []).some((x) => /Resized to 800 x 600/.test(x)));
    [r] = await batch([src], OPTS({ resize: { mode: 'long', value: 5000 } }), path.join(dir, 'o1b'));
    check('resize: a photo already smaller than the target is not enlarged', r.status === 'done' && metaOf(r.dest).dims.w === W);
    [r] = await batch([side], OPTS({ resize: { mode: 'width', value: 300 }, autoRotate: false }), path.join(dir, 'o1c'));
    a = metaOf(r.dest);
    check('resize: without auto-rotate the displayed width is what gets set', r.status === 'done' && a.o === 6 && a.dims.h === 300 && a.dims.w === 400, JSON.stringify(a.dims) + ' o=' + a.o);

    // metadata: remove location
    out = path.join(dir, 'o2'); [r] = await batch([src], OPTS({ metadata: 'no-location' }), out); a = metaOf(r.dest);
    const txt = a.raw.toString('latin1');
    check('remove location: no GPS, no place name, camera and title kept', r.status === 'done' && !hasGps(a.segs) && hasExif(a.segs) && !/Testville|GPSLatitude/.test(txt) && /TestCam/.test(txt) && /keep this title/.test(txt));
    check('remove location: noted on the row', (r.errors || []).some((x) => /Location data removed/.test(x)));
    // metadata: remove all
    [r, r2] = await batch([src, side], OPTS({ metadata: 'none' }), path.join(dir, 'o3')); a = metaOf(r.dest); b = metaOf(r2.dest);
    check('remove all: no EXIF, XMP or place name left', r.status === 'done' && !hasExif(a.segs) && !/TestCam|Testville|xmpmeta/.test(a.raw.toString('latin1')));
    check('remove all: sideways photo still comes out upright', r2.status === 'done' && b.dims.w === Ht && b.dims.h === W && b.o === 1);
    [r] = await batch([side], OPTS({ metadata: 'none', autoRotate: false }), path.join(dir, 'o3b')); a = metaOf(r.dest);
    check('remove all without auto-rotate: orientation is the only thing kept', r.status === 'done' && a.o === 6 && !/TestCam|Testville/.test(a.raw.toString('latin1')));
    // files that are not re-compressed must still be cleaned (lossless path)
    enc('low.jpg', 55); const low = path.join(dir, 'lowq.jpg'); fs.writeFileSync(low, I.rewriteJpegMeta(read(path.join(dir, 'low.jpg')), [I.exifSegOf(buildExif()), I.xmpSegOf(XMP)]));
    [r] = await batch([low], OPTS({ metadata: 'no-location' }), path.join(dir, 'o4')); a = metaOf(r.dest);
    const d1 = spawnSync(tool('djpeg'), [low], { maxBuffer: 1 << 28 }).stdout, d2 = spawnSync(tool('djpeg'), [r.dest], { maxBuffer: 1 << 28 }).stdout;
    check('remove location on a low-quality JPEG: pixels untouched, location gone', r.status === 'done' && r.lossless === true && Buffer.compare(d1, d2) === 0 && !hasGps(a.segs) && !/Testville/.test(a.raw.toString('latin1')), (r.errors || []).join('; ').slice(0, 120));
    [r] = await batch([low], OPTS({}), path.join(dir, 'o4b'));
    check('default settings still keep the location (nothing removed unasked)', r.status === 'done' && hasGps(metaOf(r.dest).segs));
    // replace mode
    const rep = path.join(dir, 'rep'); fs.mkdirSync(rep); const repF = path.join(rep, 'photo.jpg'); fs.copyFileSync(src, repF);
    [r] = await batch([repF], OPTS({ metadata: 'none', outputMode: 'overwrite' }), null);
    check('remove all in replace mode: file replaced, original in the bin', r.status === 'done' && !hasExif(metaOf(repF).segs) && fs.existsSync(repF + '.trashed') && hasGps(metaOf(repF + '.trashed').segs));

    // WebP in
    spawnSync(tool('cwebp'), ['-lossless', '-quiet', 'p.png', '-o', 'pic.webp'], { cwd: dir });
    if (fs.existsSync(path.join(dir, 'pic.webp'))) {
      [r] = await batch([path.join(dir, 'pic.webp')], OPTS({}), path.join(dir, 'o5'));
      check('WebP in: converted to a JPEG of the same size', r.status === 'done' && /\.jpg$/.test(r.dest) && metaOf(r.dest).dims.w === W && metaOf(r.dest).dims.h === Ht, r.error || path.basename(r.dest));
      [r] = await batch([path.join(dir, 'pic.webp')], OPTS({ resize: 'percent:50' }), path.join(dir, 'o5b'));
      check('WebP in + resize', r.status === 'done' && metaOf(r.dest).dims.w === W / 2);
    } else skip('WebP in', 'cwebp could not write the test file');
    fs.writeFileSync(path.join(dir, 'bad.webp'), Buffer.concat([Buffer.from('RIFF\x10\0\0\0WEBPVP8 ', 'latin1'), Buffer.alloc(40, 3)]));
    [r] = await batch([path.join(dir, 'bad.webp')], OPTS({}), path.join(dir, 'o5c'));
    check('WebP in: damaged file is a clean error', r.status === 'error' && /WebP/.test(r.error), r.error);

    // TIFF in
    let UTIF = null; try { UTIF = require('utif2'); } catch {}
    if (UTIF) {
      const rgba = Buffer.alloc(W * Ht * 4); for (let i = 0, j = 0; j < px.length; i += 4, j += 3) { rgba[i] = px[j]; rgba[i + 1] = px[j + 1]; rgba[i + 2] = px[j + 2]; rgba[i + 3] = 255; }
      fs.writeFileSync(path.join(dir, 'pic.tif'), Buffer.from(UTIF.encodeImage(rgba, W, Ht)));
      const dec = await I.decodeTiff(read(path.join(dir, 'pic.tif')));
      check('TIFF in: decoded pixels are exact', dec.width === W && dec.height === Ht && Buffer.compare(Buffer.from(dec.rgba), rgba) === 0);
      [r] = await batch([path.join(dir, 'pic.tif')], OPTS({}), path.join(dir, 'o6'));
      check('TIFF in: converted to a JPEG of the same size', r.status === 'done' && /\.jpg$/.test(r.dest) && metaOf(r.dest).dims.w === W, r.error || path.basename(r.dest));
      fs.writeFileSync(path.join(dir, 'cut.tif'), read(path.join(dir, 'pic.tif')).subarray(0, 5000));
      [r] = await batch([path.join(dir, 'cut.tif')], OPTS({}), path.join(dir, 'o6b'));
      check('TIFF in: cut-off file is a clean error', r.status === 'error' && /TIFF/.test(r.error), r.error);
    } else skip('TIFF in', 'utif2 is not installed');

    check('originals untouched by every run above', Buffer.compare(read(src), withMeta(1)) === 0 && Buffer.compare(read(side), withMeta(6)) === 0);
    check('no temp folders left behind', !fs.readdirSync(os.tmpdir()).some((n) => new RegExp(`^pixelpress-${process.pid}-`).test(n)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

(async () => {
  partA();
  if (haveBins) await partB(); else skip('engine checks (resize, metadata, WebP, TIFF on real files)', 'encoder binaries not available');
  console.log(`\n${pass} passed, ${fail} failed${skipped ? `, ${skipped} skipped` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
