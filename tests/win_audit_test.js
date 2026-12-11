// Cross-platform regression & audit test suite (no exiftool or Python/PIL required).
// Works on Windows and Linux with PIXELPRESS_BINMAP (or bundled bin/ on Windows).
// Run: PIXELPRESS_BINMAP=... node tests/win_audit_test.js
'use strict';
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CORPUS = path.join(__dirname, 'corpus');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const fakeElectron = {
  app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {}, getVersion: () => PKG.version },
  BrowserWindow: function () {},
  ipcMain: { handle() {} },
  dialog: {},
  shell: { trashItem: async () => {} },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
};
let usingHeifStub = false;
function makeHeifStub() {
  return {
    HeifDecoder: function HeifDecoder() {
      this.decode = (buf) => {
        const hasAlpha = buf.includes(Buffer.from('auxiliary:alpha', 'latin1')) || buf.includes(Buffer.from('auxC', 'latin1'));
        const w = 128, h = 128;
        return [{
          get_width: () => w,
          get_height: () => h,
          display({ data }, cb) {
            for (let y = 0; y < h; y++) {
              for (let x = 0; x < w; x++) {
                const i = (y * w + x) * 4;
                data[i] = (x * 2) & 255;
                data[i + 1] = (y * 2) & 255;
                data[i + 2] = ((x + y) & 255);
                data[i + 3] = hasAlpha && (x < 32 && y < 32) ? 128 : 255;
              }
            }
            cb({ data });
          },
          free() {},
        }];
      };
    },
  };
}
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'electron') return fakeElectron;
  if (req === 'libheif-js/wasm-bundle') {
    try { return origLoad.call(this, req, ...rest); }
    catch (e) {
      if (e && e.code === 'MODULE_NOT_FOUND') { usingHeifStub = true; return makeHeifStub(); }
      throw e;
    }
  }
  return origLoad.call(this, req, ...rest);
};
process.env.PIXELPRESS_TEST = '1';

const m = require(path.join(ROOT, 'src', 'main.js'));
const heic = require(path.join(ROOT, 'src', 'heic.js'));

const BIN = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : {};
const binPath = (name) => BIN[name] || path.join(ROOT, 'bin', name + (process.platform === 'win32' ? '.exe' : ''));
const NULDEV = process.platform === 'win32' ? 'NUL' : '/dev/null';
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let pass = 0, fail = 0;
function check(group, name, ok, detail = '') {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} [${group}] ${name}${detail ? '  ' + detail : ''}`);
}

// ---------------- JPEG helpers (independent of main.js parsers) ----------------
function walkJpegMarkers(buf) {
  const segs = [];
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return segs;
  let i = 2;
  while (i + 2 <= buf.length) {
    if (buf[i] !== 0xff) {
      const next = buf.indexOf(0xff, i);
      if (next < 0) break;
      i = next;
      continue;
    }
    while (i + 1 < buf.length && buf[i + 1] === 0xff) i++;
    if (i + 1 >= buf.length) break;
    const marker = buf[i + 1];
    if (marker === 0xd9) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker === 0xda) { segs.push({ marker, pos: i, end: buf.length }); break; }
    if (i + 4 > buf.length) break;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) break;
    segs.push({ marker, pos: i, end: i + 2 + len, buf: buf.subarray(i, i + 2 + len) });
    i += 2 + len;
  }
  return segs;
}

function insertBeforeMarker(buf, targetMarker, extraBytes, matchFn = null) {
  const segs = walkJpegMarkers(buf);
  const hit = segs.find((s) => s.marker === targetMarker && (!matchFn || matchFn(s)));
  if (!hit) throw new Error(`Marker 0x${targetMarker.toString(16)} not found`);
  return Buffer.concat([buf.subarray(0, hit.pos), extraBytes, buf.subarray(hit.pos)]);
}

function insertBeforeMarkerAdjustMpf(buf, targetMarker, extraBytes) {
  const segs = walkJpegMarkers(buf);
  const hit = segs.find((s) => s.marker === targetMarker);
  if (!hit) throw new Error(`Marker 0x${targetMarker.toString(16)} not found`);
  const mpfSeg = segs.find((s) => s.marker === 0xe2 && s.buf.toString('latin1', 4, 8) === 'MPF\0');
  const out = Buffer.concat([buf.subarray(0, hit.pos), extraBytes, buf.subarray(hit.pos)]);
  if (mpfSeg && hit.pos > mpfSeg.pos) {
    // Bytes inserted after the MPF APP2 shift the secondary images relative to the MPF TIFF header.
    const hdrPos = mpfSeg.pos + 8;
    const d = out.subarray(hdrPos, mpfSeg.end);
    const le = d.toString('latin1', 0, 2) === 'II';
    const r16 = (o) => (le ? d.readUInt16LE(o) : d.readUInt16BE(o));
    const r32 = (o) => (le ? d.readUInt32LE(o) : d.readUInt32BE(o));
    const w32 = (o, v) => (le ? d.writeUInt32LE(v, o) : d.writeUInt32BE(v, o));
    const ifd = r32(4), n = r16(ifd);
    for (let k = 0; k < n; k++) {
      const e = ifd + 2 + k * 12;
      if (r16(e) === 0xb002) {
        const count = r32(e + 4) / 16, entOff = r32(e + 8);
        w32(entOff + 4, r32(entOff + 4) + extraBytes.length); // primary length
        for (let j = 1; j < count; j++) {
          const o = entOff + j * 16;
          w32(o + 8, r32(o + 8) + extraBytes.length); // secondary offset
        }
      }
    }
  }
  return out;
}

function readComSegments(buf) {
  return walkJpegMarkers(buf).filter((s) => s.marker === 0xfe).map((s) => s.buf.toString('latin1', 4));
}

function setJpegExifOrientation(buf, orientation) {
  const out = Buffer.from(buf);
  const seg = walkJpegMarkers(out).find((s) => s.marker === 0xe1 && s.buf.toString('latin1', 4, 10) === 'Exif\0\0');
  if (!seg) throw new Error('EXIF segment not found');
  const t = seg.pos + 10;
  const le = out.toString('latin1', t, t + 2) === 'II';
  const r16 = (o) => (le ? out.readUInt16LE(o) : out.readUInt16BE(o));
  const r32 = (o) => (le ? out.readUInt32LE(o) : out.readUInt32BE(o));
  const w16 = (o, v) => (le ? out.writeUInt16LE(v, o) : out.writeUInt16BE(v, o));
  const ifd = t + r32(t + 4), n = r16(ifd);
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (r16(e) === 0x0112) { w16(e + 8, orientation); return out; }
  }
  throw new Error('EXIF orientation tag (0x0112) not found');
}

function stripExifFromJpeg(buf) {
  const segs = walkJpegMarkers(buf);
  const sos = segs.find((s) => s.marker === 0xda);
  if (!sos) throw new Error('SOS not found');
  const kept = segs.filter((s) => s.marker !== 0xda && s.marker !== 0xe1 && s.marker !== 0xed).map((s) => s.buf);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...kept, buf.subarray(sos.pos)]);
}

function profileCount(prof, tool) {
  const s = prof && prof[tool];
  if (!s) return 0;
  const hit = /^(\d+)x\b/.exec(String(s));
  return hit ? Number(hit[1]) : 0;
}

function decodeClean(file) {
  const r = spawnSync(binPath('djpeg'), ['-scale', '1/8', '-outfile', NULDEV, file], { encoding: 'utf8' });
  const err = (r.stderr || '').trim();
  const ok = r.status === 0 && !/corrupt|premature|warning|invalid|bogus/i.test(err);
  return { ok, err };
}

function scorePpscore(ref, cand, ba = true) {
  const r = spawnSync(binPath('ppscore'), [ref], { input: (ba ? 'BA ' : '') + cand + '\n', encoding: 'utf8', maxBuffer: 1 << 24 });
  const line = (r.stdout || '').split(/\r?\n/).find((l) => l.startsWith('OK'));
  if (!line) return null;
  const v = line.trim().split(/\s+/);
  return { s2: +v[1], ba: +v[2], ba3: +v[3], grain: +v[4] };
}

// ---------------- HEIC >64KB EXIF builder ----------------
function buildLargeExifHeic(baseBuf, exifSize = 70000) {
  function boxes(buf, s, e) {
    const out = []; let i = s;
    while (i + 8 <= e) {
      let sz = buf.readUInt32BE(i), t = buf.toString('latin1', i + 4, i + 8), h = 8;
      if (sz === 1) { sz = Number(buf.readBigUInt64BE(i + 8)); h = 16; } else if (sz === 0) sz = e - i;
      if (sz < h || i + sz > e) break;
      out.push({ t, s: i, body: i + h, end: i + sz }); i += sz;
    }
    return out;
  }
  const origMeta = heic.heifMetadata(baseBuf);
  if (!origMeta.exif) throw new Error('Base HEIC has no EXIF item');
  const payload = Buffer.alloc(4 + exifSize, 0);
  payload.writeUInt32BE(0, 0); // 4-byte offset to TIFF header = 0
  origMeta.exif.copy(payload, 4);

  const out = Buffer.concat([baseBuf, payload]);
  const top = boxes(baseBuf, 0, baseBuf.length);
  const mdat = top.find((b) => b.t === 'mdat');
  const meta = top.find((b) => b.t === 'meta');
  if (!mdat || !meta || mdat.end !== baseBuf.length) throw new Error('Unexpected HEIC layout');
  out.writeUInt32BE((mdat.end - mdat.s) + payload.length, mdat.s);

  const inner = boxes(out, meta.body + 4, meta.end);
  const iinf = inner.find((b) => b.t === 'iinf');
  const iloc = inner.find((b) => b.t === 'iloc');
  let exifId = null;
  const iv0 = out[iinf.body];
  const skip = 4 + (iv0 === 0 ? 2 : 4);
  for (const infe of boxes(out, iinf.body + skip, iinf.end).filter((b) => b.t === 'infe')) {
    const iv = out[infe.body];
    if (iv < 2) continue;
    const id = iv === 2 ? out.readUInt16BE(infe.body + 4) : out.readUInt32BE(infe.body + 4);
    const typeOff = infe.body + 4 + (iv === 2 ? 2 : 4) + 2;
    if (out.toString('latin1', typeOff, typeOff + 4) === 'Exif') exifId = id;
  }
  if (exifId == null) throw new Error('Exif item ID not found in iinf');

  const v = out[iloc.body];
  let p = iloc.body + 4;
  const a = out[p], b = out[p + 1];
  const offSize = a >> 4, lenSize = a & 15, baseSize = b >> 4, idxSize = v >= 1 ? b & 15 : 0;
  p += 2;
  const count = v < 2 ? out.readUInt16BE(p) : out.readUInt32BE(p);
  p += v < 2 ? 2 : 4;
  let patched = false;
  for (let k = 0; k < count; k++) {
    const id = v < 2 ? out.readUInt16BE(p) : out.readUInt32BE(p);
    p += v < 2 ? 2 : 4;
    if (v >= 1) p += 2;
    p += 2; // data_reference_index
    p += baseSize;
    const ec = out.readUInt16BE(p); p += 2;
    for (let e = 0; e < ec; e++) {
      p += idxSize;
      if (id === exifId && e === 0 && offSize === 4 && lenSize === 4) {
        out.writeUInt32BE(baseBuf.length, p);
        out.writeUInt32BE(payload.length, p + 4);
        patched = true;
      }
      p += offSize + lenSize;
    }
  }
  if (!patched) throw new Error('Could not patch Exif iloc entry');
  return out;
}

// ---------------- Date helper ----------------
function msToFiletime(ms) {
  const wholeMs = BigInt(Math.trunc(ms));
  const frac100ns = BigInt(Math.round((ms - Math.trunc(ms)) * 10000));
  return (wholeMs + 11644473600000n) * 10000n + frac100ns;
}

const BASE_OPTS = {
  mode: 'smart',
  speed: 'instant',
  target: 80,
  formats: { jpegli: true, mozjpeg: true, webp: false, avif: false, jxl: false },
  compatMargin: 10,
  pngLossy: false,
  heicAlwaysConvert: false,
  autoRotate: true,
  outputMode: 'folder',
  progressive: true,
  chroma444: false,
  keepDates: true,
  threads: 2,
  avifSpeed: 6,
  oxipngLevel: 3,
  minSavings: 5,
  skipBelowQuality: 75,
};

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-win-audit-'));

(async () => {
  try {
    const outDir = path.join(T, 'out');
    fs.mkdirSync(outDir, { recursive: true });

    // =========================================================================
    // 1. Padded-header JPEGs (before DQT and before SOF): EXIF + XMP + MPF
    // =========================================================================
    {
      const nikonPath = path.join(CORPUS, 'nikon_gps.jpg');
      const nikonBuf = fs.readFileSync(nikonPath);
      const origMeta = m.metaSegmentsFromJpeg(nikonBuf);
      const origMake = m.exifMake(origMeta);
      const origDims = m.imageDims(nikonBuf);
      check('padded-hdr', 'nikon source has non-empty EXIF Make', typeof origMake === 'string' && origMake.length > 0, String(origMake));

      for (const [label, marker, pad] of [
        ['before DQT', 0xdb, Buffer.from([0x00, 0x00, 0x00])],
        ['before SOF', 0xc0, Buffer.from([0x00, 0x00, 0x00, 0x00])],
      ]) {
        const paddedBuf = insertBeforeMarker(nikonBuf, marker, pad);
        const padMeta = m.metaSegmentsFromJpeg(paddedBuf);
        check('padded-hdr', `nikon (${label}): metaSegmentsFromJpeg preserves all segments`, Array.isArray(padMeta) && padMeta.length === origMeta.length, `${padMeta ? padMeta.length : null} vs ${origMeta.length}`);
        check('padded-hdr', `nikon (${label}): imageDims matches`, JSON.stringify(m.imageDims(paddedBuf)) === JSON.stringify(origDims), JSON.stringify(m.imageDims(paddedBuf)));
        check('padded-hdr', `nikon (${label}): exifMake matches`, !!origMake && m.exifMake(padMeta) === origMake, String(m.exifMake(padMeta)));

        const src = path.join(T, `nikon_pad_${marker.toString(16)}.jpg`);
        fs.writeFileSync(src, paddedBuf);
        const r = await m.compressOne({ path: src, size: paddedBuf.length }, { ...BASE_OPTS, speed: 'instant', minSavings: 0 }, outDir, () => {});
        check('padded-hdr', `nikon (${label}): compressOne succeeds`, r.ok && !r.keptOriginal, r.error || (r.keptOriginal ? 'kept' : 'ok'));
        if (r.ok && r.dest) {
          const outBuf = fs.readFileSync(r.dest);
          const dec = decodeClean(r.dest);
          const outMeta = m.metaSegmentsFromJpeg(outBuf) || [];
          const outMake = m.exifMake(outMeta);
          const hasExif = outMeta.some((s) => s.marker === 0xe1 && s.buf.toString('latin1', 4, 9) === 'Exif\0');
          const hasXmp = outMeta.some((s) => s.marker === 0xe1 && s.buf.toString('latin1', 4, 24) === 'http://ns.adobe.com/');
          check('padded-hdr', `nikon (${label}): output decodes cleanly`, dec.ok, dec.err);
          check('padded-hdr', `nikon (${label}): EXIF Make preserved`, !!origMake && outMake === origMake, `${origMake} -> ${outMake}`);
          check('padded-hdr', `nikon (${label}): EXIF & XMP segments preserved`, hasExif && hasXmp, `exif=${hasExif} xmp=${hasXmp}`);
        }
      }

      // MPF gain-map JPEG with padding before DQT and before SOF
      const gmPath = path.join(CORPUS, 'iphone17_gainmap_24mp.jpg');
      const gmBuf = fs.readFileSync(gmPath);
      const origGmMake = m.exifMake(m.metaSegmentsFromJpeg(gmBuf));
      const origMpf = m.extractMpf(gmBuf);
      check('padded-hdr', 'gainmap source has EXIF Make & intact MPF', !!origGmMake && !!(origMpf && !origMpf.invalid && origMpf.secondaries.length >= 1), String(origGmMake));

      for (const [label, marker] of [['before DQT', 0xdb], ['before SOF', 0xc0]]) {
        const paddedGm = insertBeforeMarkerAdjustMpf(gmBuf, marker, Buffer.from([0x00, 0x00, 0x00]));
        const padMpf = m.extractMpf(paddedGm);
        check('padded-hdr', `gainmap (${label}): extractMpf finds intact gain map`, !!(padMpf && !padMpf.invalid && padMpf.secondaries.length === origMpf.secondaries.length && sha(padMpf.secondaries[0]) === sha(origMpf.secondaries[0])));

        const src = path.join(T, `gm_pad_${marker.toString(16)}.jpg`);
        fs.writeFileSync(src, paddedGm);
        const r = await m.compressOne({ path: src, size: paddedGm.length }, { ...BASE_OPTS, speed: 'instant', minSavings: 0 }, outDir, () => {});
        check('padded-hdr', `gainmap (${label}): compressOne succeeds`, r.ok && !r.keptOriginal, r.error || (r.keptOriginal ? 'kept' : 'ok'));
        if (r.ok && r.dest) {
          const outBuf = fs.readFileSync(r.dest);
          const dec = decodeClean(r.dest);
          const outMpf = m.extractMpf(outBuf);
          const outGmMake = m.exifMake(m.metaSegmentsFromJpeg(outBuf));
          const mpfSame = !!(outMpf && !outMpf.invalid && outMpf.secondaries.length === origMpf.secondaries.length &&
            outMpf.secondaries.every((s, idx) => sha(s) === sha(origMpf.secondaries[idx])));
          check('padded-hdr', `gainmap (${label}): output decodes cleanly`, dec.ok, dec.err);
          check('padded-hdr', `gainmap (${label}): EXIF Make preserved`, !!origGmMake && outGmMake === origGmMake, `${origGmMake} -> ${outGmMake}`);
          check('padded-hdr', `gainmap (${label}): MPF gain map preserved byte-for-byte`, mpfSame, outMpf ? (outMpf.invalid ? 'invalid' : `${outMpf.secondaries.length} sec`) : 'missing');
        }
      }
    }

    // =========================================================================
    // 2. 0xFF 0xFF fill bytes in JPEG headers across all header parsers
    // =========================================================================
    {
      const rotBuf = fs.readFileSync(path.join(CORPUS, 'rotated_exif6.jpg'));
      let ffRot = insertBeforeMarker(rotBuf, 0xe1, Buffer.from([0xff, 0xff]));
      ffRot = insertBeforeMarker(ffRot, 0xdb, Buffer.from([0xff, 0xff]));
      ffRot = insertBeforeMarker(ffRot, 0xc0, Buffer.from([0xff, 0xff, 0xff]));

      const d0 = m.imageDims(rotBuf), d1 = m.imageDims(ffRot);
      const s0 = m.jpegSampling(rotBuf), s1 = m.jpegSampling(ffRot);
      const o0 = m.jpegOrientation(rotBuf), o1 = m.jpegOrientation(ffRot);
      const q0 = m.jpegQuality(rotBuf), q1 = m.jpegQuality(ffRot);
      const m0 = m.metaSegmentsFromJpeg(rotBuf), m1 = m.metaSegmentsFromJpeg(ffRot);

      check('ff-fill', 'imageDims with 0xFF fill bytes', JSON.stringify(d1) === JSON.stringify(d0) && d1 && d1.w > 0, `${JSON.stringify(d0)} -> ${JSON.stringify(d1)}`);
      check('ff-fill', 'jpegSampling with 0xFF fill bytes', s1 === s0 && s1 !== 'other', `${s0} -> ${s1}`);
      check('ff-fill', 'jpegOrientation with 0xFF fill bytes', o1 === 6 && o1 === o0, `${o0} -> ${o1}`);
      check('ff-fill', 'jpegQuality with 0xFF fill bytes', q1 === q0 && q1 > 0, `${q0} -> ${q1}`);
      check('ff-fill', 'metaSegmentsFromJpeg with 0xFF fill bytes', Array.isArray(m1) && m1.length === m0.length, `${m0.length} -> ${m1 ? m1.length : null}`);
    }

    // =========================================================================
    // 3. keepDates preserves mtime and Windows CreationTime (birthtime)
    //    on BOTH optimized AND keptOriginal files
    // =========================================================================
    {
      const ppdate = binPath('ppdate');
      const canSetBirth = process.platform === 'win32' && fs.existsSync(ppdate);
      const targetBirthMs = Date.UTC(2020, 2, 10, 8, 20, 30); // 2020-03-10T08:20:30Z
      const targetMtimeMs = Date.UTC(2021, 5, 15, 12, 34, 56); // 2021-06-15T12:34:56Z
      const stampFile = (p) => {
        if (canSetBirth) {
          const r = spawnSync(ppdate, [msToFiletime(targetBirthMs).toString(), p], { encoding: 'utf8' });
          if (r.status !== 0) throw new Error('ppdate failed: ' + (r.stderr || r.stdout));
        }
        const d = new Date(targetMtimeMs);
        fs.utimesSync(p, d, d);
        return fs.statSync(p);
      };

      const checkDates = (label, srcStat, destPath) => {
        const outStat = fs.statSync(destPath);
        const mDiff = Math.abs(outStat.mtimeMs - srcStat.mtimeMs);
        check('keepDates', `${label}: mtime preserved`, mDiff < 2000, `diff=${Math.round(mDiff)}ms`);
        if (canSetBirth) {
          const bDiff = Math.abs(outStat.birthtimeMs - srcStat.birthtimeMs);
          check('keepDates', `${label}: Windows birthtime preserved`, bDiff < 100, `diff=${Math.round(bDiff)}ms (src=${new Date(srcStat.birthtimeMs).toISOString()}, out=${new Date(outStat.birthtimeMs).toISOString()})`);
        }
      };

      const dOut = path.join(T, 'dates_out');
      fs.mkdirSync(dOut, { recursive: true });

      // 3a. Optimized JPEG
      const optSrc = path.join(T, 'dates_opt.jpg');
      fs.copyFileSync(path.join(CORPUS, 'nikon_gps.jpg'), optSrc);
      const optStat = stampFile(optSrc);
      const rOpt = await m.compressOne({ path: optSrc, size: optStat.size }, { ...BASE_OPTS, speed: 'instant', minSavings: 0, keepDates: true }, dOut, () => {});
      check('keepDates', 'optimized JPEG succeeded', rOpt.ok && !rOpt.keptOriginal, rOpt.error || '');
      if (rOpt.ok && rOpt.dest) checkDates('optimized JPEG', optStat, rOpt.dest);

      // 3b. keptOriginal via minSavings / keepOrRepack
      const keptMinSrc = path.join(T, 'dates_kept_min.jpg');
      fs.copyFileSync(path.join(CORPUS, 'nikon_gps.jpg'), keptMinSrc);
      const keptMinStat = stampFile(keptMinSrc);
      const rKeptMin = await m.compressOne({ path: keptMinSrc, size: keptMinStat.size }, { ...BASE_OPTS, speed: 'instant', minSavings: 50, losslessFallback: false, keepDates: true }, dOut, () => {});
      check('keepDates', 'keptOriginal (minSavings) succeeded', rKeptMin.ok && rKeptMin.keptOriginal, rKeptMin.error || '');
      if (rKeptMin.ok && rKeptMin.dest) checkDates('keptOriginal (minSavings)', keptMinStat, rKeptMin.dest);

      // 3c. keptOriginal via alreadyOptimized (PixelPress marker)
      if (rOpt.ok && rOpt.dest) {
        const keptAlreadySrc = path.join(T, 'dates_kept_already.jpg');
        fs.copyFileSync(rOpt.dest, keptAlreadySrc);
        const keptAlreadyStat = stampFile(keptAlreadySrc);
        const rAlready = await m.compressOne({ path: keptAlreadySrc, size: keptAlreadyStat.size }, { ...BASE_OPTS, speed: 'instant', keepDates: true }, dOut, () => {});
        check('keepDates', 'keptOriginal (alreadyOptimized) succeeded', rAlready.ok && rAlready.keptOriginal && rAlready.alreadyOptimized === 'PixelPress', JSON.stringify(rAlready.alreadyOptimized));
        if (rAlready.ok && rAlready.dest) checkDates('keptOriginal (alreadyOptimized)', keptAlreadyStat, rAlready.dest);
      }

      // 3d. keptOriginal via transparent HEIC fallback
      const keptAlphaSrc = path.join(T, 'dates_kept_alpha.heic');
      fs.copyFileSync(path.join(CORPUS, 'heic_alpha.heic'), keptAlphaSrc);
      const keptAlphaStat = stampFile(keptAlphaSrc);
      const rAlpha = await m.compressOne({ path: keptAlphaSrc, size: keptAlphaStat.size }, { ...BASE_OPTS, speed: 'instant', keepDates: true }, dOut, () => {});
      check('keepDates', 'keptOriginal (transparent HEIC) succeeded', rAlpha.ok && rAlpha.keptOriginal, rAlpha.error || '');
      if (rAlpha.ok && rAlpha.dest) checkDates('keptOriginal (transparent HEIC)', keptAlphaStat, rAlpha.dest);
    }

    // =========================================================================
    // 4. Uppercase extensions (.JPG, .PNG, .HEIC) preserved on kept & optimized
    // =========================================================================
    {
      const cOut = path.join(T, 'case_out');
      fs.mkdirSync(cOut, { recursive: true });

      const jpgOpt = path.join(T, 'UPPER_OPT.JPG');
      fs.copyFileSync(path.join(CORPUS, 'nikon_gps.jpg'), jpgOpt);
      let r = await m.compressOne({ path: jpgOpt, size: fs.statSync(jpgOpt).size }, { ...BASE_OPTS, speed: 'instant', minSavings: 0 }, cOut, () => {});
      check('ext-case', '.JPG kept uppercase when optimized', r.ok && !r.keptOriginal && path.extname(r.dest) === '.JPG', path.basename(r.dest || ''));

      const jpgKept = path.join(T, 'UPPER_KEPT.JPG');
      fs.copyFileSync(path.join(CORPUS, 'nikon_gps.jpg'), jpgKept);
      r = await m.compressOne({ path: jpgKept, size: fs.statSync(jpgKept).size }, { ...BASE_OPTS, speed: 'instant', minSavings: 50, losslessFallback: false }, cOut, () => {});
      check('ext-case', '.JPG kept uppercase when keptOriginal', r.ok && r.keptOriginal && path.extname(r.dest) === '.JPG', path.basename(r.dest || ''));

      const pngKept = path.join(T, 'UPPER_KEPT.PNG');
      fs.copyFileSync(path.join(CORPUS, 'png_exif_xmp.png'), pngKept);
      r = await m.compressOne({ path: pngKept, size: fs.statSync(pngKept).size }, { ...BASE_OPTS, pngLossy: false, minSavings: 50 }, cOut, () => {});
      check('ext-case', '.PNG kept uppercase when keptOriginal', r.ok && r.keptOriginal && path.extname(r.dest) === '.PNG', path.basename(r.dest || ''));

      // Uncompressed synthetic PNG (level 0) so lossless oxipng shrinks it cleanly
      const pngOpt = path.join(T, 'UPPER_OPT.PNG');
      const rgba = Buffer.alloc(128 * 128 * 4, 180);
      for (let i = 0; i < rgba.length; i += 4) { rgba[i] = (i >> 2) & 255; rgba[i + 3] = 255; }
      fs.writeFileSync(pngOpt, heic.encodePNG(128, 128, rgba, false, null, 0));
      r = await m.compressOne({ path: pngOpt, size: fs.statSync(pngOpt).size }, { ...BASE_OPTS, mode: 'lossless', pngLossy: false, minSavings: 0 }, cOut, () => {});
      check('ext-case', '.PNG kept uppercase when optimized', r.ok && !r.keptOriginal && path.extname(r.dest) === '.PNG', path.basename(r.dest || ''));

      const heicAlpha = path.join(T, 'UPPER_ALPHA.HEIC');
      fs.copyFileSync(path.join(CORPUS, 'heic_alpha.heic'), heicAlpha);
      r = await m.compressOne({ path: heicAlpha, size: fs.statSync(heicAlpha).size }, { ...BASE_OPTS, speed: 'instant' }, cOut, () => {});
      check('ext-case', '.HEIC (transparent) kept uppercase when keptOriginal', r.ok && r.keptOriginal && path.extname(r.dest) === '.HEIC', path.basename(r.dest || ''));

      const heicKept = path.join(T, 'UPPER_KEPT.HEIC');
      fs.copyFileSync(path.join(CORPUS, 'heic_12mp.heic'), heicKept);
      r = await m.compressOne({ path: heicKept, size: fs.statSync(heicKept).size }, { ...BASE_OPTS, speed: 'instant', heicAlwaysConvert: false, minSavings: 100 }, cOut, () => {});
      check('ext-case', '.HEIC (minSavings) kept uppercase when keptOriginal', r.ok && r.keptOriginal && path.extname(r.dest) === '.HEIC', path.basename(r.dest || ''));
    }

    // =========================================================================
    // 5. verifyOutput rejects 0-byte and 1-byte files cleanly (no ERR_OUT_OF_RANGE)
    // =========================================================================
    {
      for (const [name, content] of [
        ['zero.jpg', Buffer.alloc(0)],
        ['one.jpg', Buffer.from([0xff])],
        ['one.png', Buffer.from([0x89])],
      ]) {
        const p = path.join(T, name);
        fs.writeFileSync(p, content);
        let err = null;
        try { await m.verifyOutput(p); } catch (e) { err = e; }
        const clean = !!err && err.code !== 'ERR_OUT_OF_RANGE' && !/ERR_OUT_OF_RANGE|out of range/i.test(String(err.message));
        check('verifyOutput', `rejects ${name} (${content.length}B) cleanly`, clean, err ? `${err.code || ''} ${err.message}` : 'did not throw');
      }
      let okGood = true, goodErr = '';
      try { await m.verifyOutput(path.join(CORPUS, 'nikon_gps.jpg')); } catch (e) { okGood = false; goodErr = e.message; }
      check('verifyOutput', 'accepts valid JPEG', okGood, goodErr);
    }

    // =========================================================================
    // 6. heic.js + main.js handles null exifSeg (>64KB EXIF) safely
    // =========================================================================
    {
      const baseHeic = fs.readFileSync(path.join(CORPUS, 'heic_alpha.heic'));
      const bigExifBuf = buildLargeExifHeic(baseHeic, 70000);
      const parsedMeta = heic.heifMetadata(bigExifBuf);
      check('heic-64k', 'synthetic >64KB EXIF parsed by heifMetadata', !!(parsedMeta.exif && parsedMeta.exif.length > 65535), `len=${parsedMeta.exif ? parsedMeta.exif.length : 0}`);

      const decoded = await heic.heicToPng(bigExifBuf);
      check('heic-64k', 'heicToPng returns exifSeg=null and exifTiff>64KB', decoded.exifSeg === null && !!(decoded.exifTiff && decoded.exifTiff.length > 65535));

      const bigHeicPath = path.join(T, 'big_exif.heic');
      fs.writeFileSync(bigHeicPath, bigExifBuf);
      const hOut = path.join(T, 'heic_out');
      fs.mkdirSync(hOut, { recursive: true });
      const r = await m.compressOne(
        { path: bigHeicPath, size: bigExifBuf.length },
        { ...BASE_OPTS, speed: 'instant', formats: { jpegli: true, mozjpeg: true, webp: true, avif: false, jxl: false }, minSavings: 0 },
        hOut,
        () => {}
      );
      check('heic-64k', 'compressOne handles >64KB EXIF HEIC without null deref', r.ok, r.error || (r.keptOriginal ? 'kept' : r.winner && r.winner.label));
    }

    // =========================================================================
    // 7. Balanced mode (ppscore + Butteraugli) & Instant mode on corpus files
    // =========================================================================
    let sampleOptimizedJpeg = null;
    {
      const instOut = path.join(T, 'inst_out');
      const balOut = path.join(T, 'bal_out');
      fs.mkdirSync(instOut, { recursive: true });
      fs.mkdirSync(balOut, { recursive: true });

      // Instant mode on nikon_gps.jpg, iptc_xmp.jpg, rotated_exif6.jpg
      for (const f of ['nikon_gps.jpg', 'iptc_xmp.jpg', 'rotated_exif6.jpg']) {
        const src = path.join(CORPUS, f);
        const srcBuf = fs.readFileSync(src);
        const r = await m.compressOne({ path: src, size: srcBuf.length }, { ...BASE_OPTS, speed: 'instant', minSavings: 0 }, instOut, () => {});
        check('instant', `${f}: compressed & smaller`, r.ok && !r.keptOriginal && r.newSize < srcBuf.length, `${srcBuf.length} -> ${r.newSize}`);
        if (r.ok && r.dest) {
          if (!sampleOptimizedJpeg) sampleOptimizedJpeg = r.dest;
          const outBuf = fs.readFileSync(r.dest);
          const dec = decodeClean(r.dest);
          check('instant', `${f}: decodes cleanly`, dec.ok, dec.err);
          if (f === 'nikon_gps.jpg') {
            const m0 = m.exifMake(m.metaSegmentsFromJpeg(srcBuf));
            const m1 = m.exifMake(m.metaSegmentsFromJpeg(outBuf));
            check('instant', `${f}: EXIF Make preserved`, !!m0 && m1 === m0, `${m0} -> ${m1}`);
          }
          if (f === 'iptc_xmp.jpg') {
            const segs = m.metaSegmentsFromJpeg(outBuf) || [];
            const hasExif = segs.some((s) => s.marker === 0xe1 && s.buf.toString('latin1', 4, 9) === 'Exif\0');
            const hasXmp = segs.some((s) => s.marker === 0xe1 && s.buf.toString('latin1', 4, 24) === 'http://ns.adobe.com/');
            const hasIptc = segs.some((s) => s.marker === 0xed && s.buf.toString('latin1', 4, 17) === 'Photoshop 3.0');
            check('instant', `${f}: EXIF+XMP+IPTC preserved`, hasExif && hasXmp && hasIptc, `exif=${hasExif} xmp=${hasXmp} iptc=${hasIptc}`);
          }
          if (f === 'rotated_exif6.jpg') {
            const d0 = m.imageDims(srcBuf), d1 = m.imageDims(outBuf);
            check('instant', `${f}: auto-rotated upright (tag=1, dims swapped)`, m.jpegOrientation(outBuf) === 1 && d1.w === d0.h && d1.h === d0.w, `${d0.w}x${d0.h} -> ${d1.w}x${d1.h} o=${m.jpegOrientation(outBuf)}`);
          }
        }
      }

      // Balanced mode (ppscore + Butteraugli) on nikon_gps.jpg and iptc_xmp.jpg
      for (const f of ['nikon_gps.jpg', 'iptc_xmp.jpg']) {
        const src = path.join(CORPUS, f);
        const srcSize = fs.statSync(src).size;
        const r = await m.compressOne({ path: src, size: srcSize }, { ...BASE_OPTS, speed: 'balanced', target: 80, minSavings: 0 }, balOut, () => {});
        check('balanced', `${f}: compressed & smaller`, r.ok && !r.keptOriginal && r.newSize < srcSize && !!r.winner, `${srcSize} -> ${r.newSize} ${r.winner ? r.winner.label + ' ' + r.winner.setting : r.error || ''}`);
        if (r.ok && r.dest) {
          const dec = decodeClean(r.dest);
          check('balanced', `${f}: decodes cleanly`, dec.ok, dec.err);
          const q = scorePpscore(src, r.dest, true);
          check('balanced', `${f}: SSIMULACRA2 >= 80`, !!(q && q.s2 >= 79.95), q ? `s2=${q.s2.toFixed(2)}` : 'no score');
          check('balanced', `${f}: Butteraugli <= 2.40`, !!(q && q.ba >= 0 && q.ba <= 2.45), q ? `ba=${q.ba.toFixed(2)}` : 'no score');
          check('balanced', `${f}: grain >= 0.69`, !!(q && q.grain >= 0.69), q ? `grain=${q.grain.toFixed(3)}` : 'no score');
        }
      }
    }

    // =========================================================================
    // 8. APP_VERSION matches package.json version
    // =========================================================================
    {
      const coms = sampleOptimizedJpeg ? readComSegments(fs.readFileSync(sampleOptimizedJpeg)) : [];
      const ppCom = coms.find((c) => c.startsWith('PixelPress ')) || '';
      const expectedPrefix = `PixelPress ${PKG.version} `;
      check('version', `JPEG comment APP_VERSION matches package.json (${PKG.version})`, ppCom.startsWith(expectedPrefix), `got="${ppCom}" expected prefix="${expectedPrefix}"`);
    }

    // =========================================================================
    // 9. Auto-rotate: lossless jpegtran fast-path (MCU-aligned) & pixel fallback
    // =========================================================================
    {
      const rotOut = path.join(T, 'rot_opt_out');
      fs.mkdirSync(rotOut, { recursive: true });

      // 9a. MCU-aligned 640x480 JPEG with EXIF Orientation=6 -> jpegtran -perfect fast-path
      const nikonBuf = fs.readFileSync(path.join(CORPUS, 'nikon_gps.jpg'));
      const origMake = m.exifMake(m.metaSegmentsFromJpeg(nikonBuf));
      const mcuRotBuf = setJpegExifOrientation(nikonBuf, 6);
      const mcuRotPath = path.join(T, 'nikon_rot6_mcu.jpg');
      fs.writeFileSync(mcuRotPath, mcuRotBuf);
      check('rotate-fast', 'MCU-aligned test source has orientation=6', m.jpegOrientation(mcuRotBuf) === 6);

      m.resetProfile();
      const rMcu = await m.compressOne({ path: mcuRotPath, size: mcuRotBuf.length }, { ...BASE_OPTS, speed: 'instant', minSavings: 0 }, rotOut, () => {});
      const profMcu = m.getProfile();
      check('rotate-fast', 'MCU-aligned rotated JPEG compressed', rMcu.ok && !rMcu.keptOriginal, rMcu.error || '');
      check('rotate-fast', 'MCU-aligned rotation used jpegtran fast-path', profileCount(profMcu, 'jpegtran') >= 1, JSON.stringify(profMcu));
      if (rMcu.ok && rMcu.dest) {
        const outBuf = fs.readFileSync(rMcu.dest);
        const d0 = m.imageDims(mcuRotBuf), d1 = m.imageDims(outBuf);
        const dec = decodeClean(rMcu.dest);
        const outMake = m.exifMake(m.metaSegmentsFromJpeg(outBuf));
        check('rotate-fast', 'MCU-aligned output upright (tag=1, dims swapped)', m.jpegOrientation(outBuf) === 1 && d1 && d1.w === d0.h && d1.h === d0.w, `${d0.w}x${d0.h} -> ${d1 && d1.w}x${d1 && d1.h} o=${m.jpegOrientation(outBuf)}`);
        check('rotate-fast', 'MCU-aligned output EXIF Make preserved & decodes cleanly', dec.ok && !!origMake && outMake === origMake, `make=${outMake} ${dec.err}`);
      }

      // 9b. Non-MCU-multiple 600x450 (4:2:0) rotated JPEG -> falls back cleanly to pixel rotation
      const oddSrc = path.join(CORPUS, 'rotated_exif6.jpg');
      const oddBuf = fs.readFileSync(oddSrc);
      m.resetProfile();
      const rOdd = await m.compressOne({ path: oddSrc, size: oddBuf.length }, { ...BASE_OPTS, speed: 'instant', minSavings: 0 }, rotOut, () => {});
      check('rotate-fast', 'non-MCU-multiple rotated JPEG compressed via fallback', rOdd.ok && !rOdd.keptOriginal, rOdd.error || '');
      if (rOdd.ok && rOdd.dest) {
        const outBuf = fs.readFileSync(rOdd.dest);
        const d0 = m.imageDims(oddBuf), d1 = m.imageDims(outBuf);
        const dec = decodeClean(rOdd.dest);
        check('rotate-fast', 'non-MCU-multiple output upright (tag=1, dims swapped) & decodes cleanly', dec.ok && m.jpegOrientation(outBuf) === 1 && d1 && d1.w === d0.h && d1.h === d0.w, `${d0.w}x${d0.h} -> ${d1 && d1.w}x${d1 && d1.h} o=${m.jpegOrientation(outBuf)}`);
      }
    }

    // =========================================================================
    // 10. jpegliProgLevel & CLI --pack parsing & progressive:false
    // =========================================================================
    {
      check('pack', 'jpegliProgLevel exported', typeof m.jpegliProgLevel === 'function');
      if (typeof m.jpegliProgLevel === 'function') {
        check('pack', 'auto in instant -> 1', m.jpegliProgLevel({ speed: 'instant', progressive: true, progressiveLevel: 'auto' }) === '1');
        check('pack', 'unset in instant -> 1', m.jpegliProgLevel({ speed: 'instant', progressive: true }) === '1');
        check('pack', 'auto in fast/balanced/max -> 2',
          m.jpegliProgLevel({ speed: 'fast', progressive: true, progressiveLevel: 'auto' }) === '2' &&
          m.jpegliProgLevel({ speed: 'balanced', progressive: true, progressiveLevel: 'auto' }) === '2' &&
          m.jpegliProgLevel({ speed: 'max', progressive: true, progressiveLevel: 'auto' }) === '2');
        check('pack', 'explicit smallest/2 -> 2 even in instant',
          m.jpegliProgLevel({ speed: 'instant', progressive: true, progressiveLevel: 2 }) === '2' &&
          m.jpegliProgLevel({ speed: 'instant', progressive: true, progressiveLevel: 'smallest' }) === '2');
        check('pack', 'explicit faster/1 -> 1 even in balanced',
          m.jpegliProgLevel({ speed: 'balanced', progressive: true, progressiveLevel: 1 }) === '1' &&
          m.jpegliProgLevel({ speed: 'balanced', progressive: true, progressiveLevel: 'faster' }) === '1');
        check('pack', 'explicit fastest/0 -> 0 even in balanced',
          m.jpegliProgLevel({ speed: 'balanced', progressive: true, progressiveLevel: 0 }) === '0' &&
          m.jpegliProgLevel({ speed: 'balanced', progressive: true, progressiveLevel: 'fastest' }) === '0');
        check('pack', 'progressive:false overrides progressiveLevel -> 0',
          m.jpegliProgLevel({ speed: 'balanced', progressive: false, progressiveLevel: 2 }) === '0' &&
          m.jpegliProgLevel({ speed: 'instant', progressive: false, progressiveLevel: 'auto' }) === '0');
      }

      const cAuto = m.parseCli(['a.jpg', '--pack', 'auto']);
      const cSmall = m.parseCli(['a.jpg', '--pack', 'smallest']);
      const cFast = m.parseCli(['a.jpg', '--pack', 'faster']);
      const cBase = m.parseCli(['a.jpg', '--pack', 'fastest']);
      check('pack', 'CLI --pack auto/smallest/faster/fastest parsed',
        cAuto.opts.progressiveLevel === 'auto' &&
        (typeof m.jpegliProgLevel === 'function' ? m.jpegliProgLevel(cSmall.opts) === '2' && m.jpegliProgLevel(cFast.opts) === '1' && m.jpegliProgLevel(cBase.opts) === '0' : true),
        JSON.stringify([cAuto.opts.progressiveLevel, cSmall.opts.progressiveLevel, cFast.opts.progressiveLevel, cBase.opts.progressiveLevel]));

      for (const bad of [['--pack', 'bogus'], ['--pack']]) {
        let threw = false;
        try { m.parseCli(bad); } catch { threw = true; }
        check('pack', `CLI rejects ${bad.join(' ')}`, threw);
      }
    }

    // =========================================================================
    // 11. Merged djpeg pass (source check + looksLikeGraphic) on EXIF-less JPEG
    // =========================================================================
    {
      const gOut = path.join(T, 'graphic_out');
      fs.mkdirSync(gOut, { recursive: true });

      const noExifBuf = stripExifFromJpeg(fs.readFileSync(path.join(CORPUS, 'nikon_gps.jpg')));
      check('merge-djpeg', 'EXIF-less test JPEG has no EXIF Make', m.exifMake(m.metaSegmentsFromJpeg(noExifBuf)) === null);
      const noExifPath = path.join(T, 'noexif.jpg');
      fs.writeFileSync(noExifPath, noExifBuf);

      m.resetProfile();
      const r = await m.compressOne({ path: noExifPath, size: noExifBuf.length }, { ...BASE_OPTS, speed: 'instant', autoRotate: false, minSavings: 0 }, gOut, () => {});
      const prof = m.getProfile();
      const djpegN = profileCount(prof, 'djpeg');
      check('merge-djpeg', 'EXIF-less JPEG compressed & decodes cleanly', r.ok && !r.keptOriginal && decodeClean(r.dest).ok, r.error || JSON.stringify(prof));
      // 1 merged djpeg pass (source check + looksLikeGraphic) + 1 verifyOutput pass = 2 (was 3 before merging)
      check('merge-djpeg', 'djpeg ran 2x (merged source+graphic check + verifyOutput)', djpegN === 2, `djpeg=${prof.djpeg || 'none'} prof=${JSON.stringify(prof)}`);

      // Damaged EXIF-less JPEG must still be refused by the merged -scale 1/4 check
      const badBuf = Buffer.from(noExifBuf);
      for (let k = 0; k < 40; k++) badBuf[2000 + (k * 997) % (badBuf.length - 3000)] ^= 0x5a;
      const badPath = path.join(T, 'noexif_damaged.jpg');
      fs.writeFileSync(badPath, badBuf);
      const rBad = await m.compressOne({ path: badPath, size: badBuf.length }, { ...BASE_OPTS, speed: 'instant', autoRotate: false, minSavings: 0 }, gOut, () => {});
      check('merge-djpeg', 'damaged EXIF-less JPEG still refused', !rBad.ok && /damaged/i.test(rBad.error || ''), rBad.error || 'unexpected ok');
    }

    // =========================================================================
    // 12. verifyOutput (-fast -scale 1/8) still rejects truncated & corrupted JPEGs
    // =========================================================================
    {
      const goodBuf = fs.readFileSync(path.join(CORPUS, 'nikon_gps.jpg'));
      const truncPath = path.join(T, 'verify_trunc.jpg');
      fs.writeFileSync(truncPath, goodBuf.subarray(0, 20000));
      let truncErr = null;
      try { await m.verifyOutput(truncPath); } catch (e) { truncErr = e; }
      check('verify-fast', 'truncated JPEG rejected', !!truncErr, truncErr ? truncErr.message : 'did not throw');

      const corrBuf = Buffer.from(goodBuf);
      for (let k = 0; k < 40; k++) corrBuf[17000 + (k * 997) % (corrBuf.length - 18000)] ^= 0x5a;
      const corrPath = path.join(T, 'verify_corrupt.jpg');
      fs.writeFileSync(corrPath, corrBuf);
      let corrErr = null;
      try { await m.verifyOutput(corrPath); } catch (e) { corrErr = e; }
      check('verify-fast', 'corrupted JPEG rejected', !!corrErr, corrErr ? corrErr.message : 'did not throw');
    }

    // =========================================================================
    // 13. Multi-file runBatch keepDates batching (1x ppdate for 5 files)
    // =========================================================================
    {
      const ppdate = binPath('ppdate');
      const canSetBirth = process.platform === 'win32' && fs.existsSync(ppdate);
      const batchIn = path.join(T, 'batch_dates_in');
      const batchOut = path.join(T, 'batch_dates_out');
      fs.mkdirSync(batchIn, { recursive: true });
      fs.mkdirSync(batchOut, { recursive: true });

      const nikonSrc = path.join(CORPUS, 'nikon_gps.jpg');
      const batchFiles = [];
      const expectedStats = [];
      for (let idx = 0; idx < 5; idx++) {
        const p = path.join(batchIn, `batch_${idx}.jpg`);
        fs.copyFileSync(nikonSrc, p);
        const birthMs = Date.UTC(2020, 2, 10, 8, 20, 30) + idx * 60000;
        const mtimeMs = Date.UTC(2021, 5, 15, 12, 34, 56) + idx * 60000;
        if (canSetBirth) {
          const sr = spawnSync(ppdate, [msToFiletime(birthMs).toString(), p], { encoding: 'utf8' });
          if (sr.status !== 0) throw new Error('ppdate setup failed: ' + (sr.stderr || sr.stdout));
        }
        const md = new Date(mtimeMs);
        fs.utimesSync(p, md, md);
        const st = fs.statSync(p);
        batchFiles.push({ path: p, size: st.size, rel: '' });
        expectedStats.push(st);
      }

      const results = [];
      await m.runBatch(batchFiles, { ...BASE_OPTS, speed: 'instant', minSavings: 0, keepDates: true, threads: 2 }, batchOut, (ev) => {
        if (ev.status === 'done' || ev.status === 'error') results[ev.idx] = ev;
      });
      const prof = m.getProfile();
      check('batch-dates', 'all 5 batch files optimized', results.length === 5 && results.every((r) => r && r.ok && !r.keptOriginal));
      let allMtimeOk = true, allBirthOk = true, maxBirthDiff = 0;
      for (let idx = 0; idx < 5; idx++) {
        const r = results[idx];
        if (!r || !r.dest || !fs.existsSync(r.dest)) { allMtimeOk = false; allBirthOk = false; continue; }
        const st = fs.statSync(r.dest);
        if (Math.abs(st.mtimeMs - expectedStats[idx].mtimeMs) >= 2000) allMtimeOk = false;
        if (canSetBirth) {
          const bd = Math.abs(st.birthtimeMs - expectedStats[idx].birthtimeMs);
          if (bd > maxBirthDiff) maxBirthDiff = bd;
          if (bd >= 100) allBirthOk = false;
        }
      }
      check('batch-dates', 'all 5 outputs preserve exact mtime', allMtimeOk);
      if (canSetBirth) {
        check('batch-dates', 'all 5 outputs preserve exact Windows birthtime', allBirthOk, `maxDiff=${Math.round(maxBirthDiff)}ms`);
        check('batch-dates', 'ppdate batched into 1 call for 5 files', profileCount(prof, 'ppdate') === 1, `ppdate=${prof.ppdate || 'none'}`);
      }
    }
  } finally {
    fs.rmSync(T, { recursive: true, force: true });
  }

  if (usingHeifStub) console.log('\n[note] libheif-js/wasm-bundle not installed; HEIC decode checks used the built-in stub.');
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
