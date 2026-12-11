// Standalone unit & contract tests for the modular PixelPress engine (no external binaries or corpus required).
// Run: node tests/engine_unit_test.js
'use strict';
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const fakeElectron = {
  app: {
    isPackaged: false,
    whenReady: () => new Promise(() => {}),
    on() {},
    getVersion: () => PKG.version,
    getPath: () => os.tmpdir(),
  },
  BrowserWindow: function () {},
  ipcMain: { handle() {} },
  dialog: {},
  shell: { trashItem: async (p) => { fs.rmSync(p, { force: true }); } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
};
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  return req === 'electron' ? fakeElectron : origLoad.call(this, req, ...rest);
};
process.env.PIXELPRESS_TEST = '1';

const m = require(path.join(ROOT, 'src', 'main.js'));

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
}

// ---------------- binary builders ----------------
function mkJpegSeg(marker, payload) {
  const h = Buffer.from([0xff, marker, 0, 0]);
  h.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([h, payload]);
}
function mkSof(marker, w, h, comps, bits = 8) {
  // comps: [[id, hSamp, vSamp, qt], ...]
  const body = Buffer.alloc(6 + comps.length * 3);
  body[0] = bits;
  body.writeUInt16BE(h, 1);
  body.writeUInt16BE(w, 3);
  body[5] = comps.length;
  comps.forEach(([id, hs, vs, qt], i) => {
    body[6 + i * 3] = id;
    body[6 + i * 3 + 1] = ((hs & 0xf) << 4) | (vs & 0xf);
    body[6 + i * 3 + 2] = qt;
  });
  return mkJpegSeg(marker, body);
}
function mkDqt(tableId, values) {
  const body = Buffer.alloc(65);
  body[0] = tableId & 0x0f;
  for (let i = 0; i < 64; i++) body[1 + i] = values[i];
  return mkJpegSeg(0xdb, body);
}
function mkSyntheticJpeg({ w = 640, h = 480, sof = 0xc0, comps = [[1, 2, 2, 0], [2, 1, 1, 1], [3, 1, 1, 1]], bits = 8, extraSegs = [], trailer = Buffer.alloc(0), dqt = null } = {}) {
  const segs = [Buffer.from([0xff, 0xd8]), ...extraSegs];
  if (dqt) segs.push(dqt);
  segs.push(mkSof(sof, w, h, comps, bits));
  // Minimal SOS + dummy scan + EOI
  segs.push(Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9]));
  if (trailer.length) segs.push(trailer);
  return Buffer.concat(segs);
}
function mkExifTiff({ le = true, orientation = 1, make = null } = {}) {
  const entries = [];
  if (orientation != null) entries.push({ tag: 0x0112, type: 3, count: 1, val: orientation });
  let extra = Buffer.alloc(0);
  if (make != null) {
    const s = Buffer.from(make + '\0', 'latin1');
    entries.push({ tag: 0x010f, type: 2, count: s.length, str: s });
  }
  const ifdStart = 8;
  const dataStart = ifdStart + 2 + entries.length * 12 + 4;
  const chunks = [];
  let curOff = dataStart;
  const hdr = Buffer.alloc(dataStart);
  hdr.write(le ? 'II' : 'MM', 0, 'latin1');
  if (le) { hdr.writeUInt16LE(42, 2); hdr.writeUInt32LE(ifdStart, 4); hdr.writeUInt16LE(entries.length, ifdStart); }
  else { hdr.writeUInt16BE(42, 2); hdr.writeUInt32BE(ifdStart, 4); hdr.writeUInt16BE(entries.length, ifdStart); }
  entries.forEach((e, idx) => {
    const o = ifdStart + 2 + idx * 12;
    if (le) { hdr.writeUInt16LE(e.tag, o); hdr.writeUInt16LE(e.type, o + 2); hdr.writeUInt32LE(e.count, o + 4); }
    else { hdr.writeUInt16BE(e.tag, o); hdr.writeUInt16BE(e.type, o + 2); hdr.writeUInt32BE(e.count, o + 4); }
    if (e.str) {
      if (e.str.length <= 4) e.str.copy(hdr, o + 8);
      else {
        if (le) hdr.writeUInt32LE(curOff, o + 8); else hdr.writeUInt32BE(curOff, o + 8);
        chunks.push(e.str);
        curOff += e.str.length;
      }
    } else {
      if (le) hdr.writeUInt16LE(e.val, o + 8); else hdr.writeUInt16BE(e.val, o + 8);
    }
  });
  return Buffer.concat([hdr, ...chunks]);
}
function mkExifApp1(tiff) {
  return mkJpegSeg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]));
}
function mkPngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
}
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function mkPng(w, h, ct, extra = []) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = ct;
  return Buffer.concat([PNG_SIG, mkPngChunk('IHDR', ihdr), ...extra, mkPngChunk('IDAT', Buffer.alloc(4)), mkPngChunk('IEND', Buffer.alloc(0))]);
}

(async () => {
  // 1. Export contract: every historical PIXELPRESS_TEST export must remain intact
  const EXPECTED_EXPORTS = [
    'APP_VERSION', 'jpegliProgLevel', 'applyDates', 'msToFiletime', 'sniff',
    'jpegSegments', 'jpegComponents', 'jpegNeedsDecode', 'jpegEnd', 'jpegTrailer',
    'jpegCheckResult', 'parseCli', 'runCli', 'runBatch', 'undoLastBatch', 'undoInfo',
    'parseRecycleInfo', 'recycleFind', 'outDirFor', 'looksLikeGraphic', 'exifMake',
    'exifUpright', 'fixContainerLengths', 'extractApp14', 'spliceApp14', 'cleanStaleTemp',
    'losslessRepack', 'jpegSampling', 'jpegQuality', 'journalRecover', 'journalLog',
    'journalStart', 'placeOutput', 'verifyOutput', 'optimizedBy', 'addComment', 'MEM',
    'imageDims', 'memEstimate', 'extractMpf', 'attachMpf', 'SLOTS', 'resetProfile',
    'getProfile', 'compressOne', 'buildCandidates', 'transplantJpegMetadata',
    'metaSegmentsFromJpeg', 'searchEncoder', 'jpegOrientation', 'pngHasAlpha',
    'pngHasIcc', 'pngMetaSegments', 'expandPaths',
  ];
  const missingExports = EXPECTED_EXPORTS.filter((k) => m[k] === undefined);
  check('main.js preserves all 54 PIXELPRESS_TEST exports', missingExports.length === 0, missingExports.join(', '));
  check('APP_VERSION matches package.json', m.APP_VERSION === PKG.version, `${m.APP_VERSION} vs ${PKG.version}`);

  // 2. Modular engine layout & pack.sh sed hook invariants in src/main.js
  const engineDir = path.join(ROOT, 'src', 'engine');
  const engineFiles = fs.existsSync(engineDir) ? fs.readdirSync(engineDir).filter((f) => f.endsWith('.js')).sort() : [];
  check('src/engine/ exists with modular submodules', engineFiles.length >= 2, engineFiles.join(', '));
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  check('src/main.js has top-level `const BINMAP =` line for pack.sh', /^const BINMAP = /m.test(mainSrc));
  check('src/main.js has `else if (!process.env.PIXELPRESS_TEST) app.whenReady` line for pack.sh', /^else if \(!process\.env\.PIXELPRESS_TEST\) app\.whenReady/m.test(mainSrc));
  check('src/main.js has `PIXELPRESS_TEST) module.exports` line for pack.sh', /PIXELPRESS_TEST\) module\.exports/.test(mainSrc));

  // 3. sniff()
  check('sniff detects JPEG (normal and padded SOI)',
    m.sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])) === 'jpeg' &&
    m.sniff(Buffer.from([0xff, 0xd8, 0x00, 0x00, 0xff, 0xdb, 0, 0])) === 'jpeg');
  check('sniff detects PNG', m.sniff(PNG_SIG) === 'png');
  const ftyp = (brand) => Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftyp' + brand + '\0\0\0\0', 'latin1')]);
  check('sniff detects HEIC (heic/mif1)', m.sniff(ftyp('heic')) === 'heic' && m.sniff(ftyp('mif1')) === 'heic');
  check('sniff returns null on unknown/empty', m.sniff(Buffer.alloc(0)) === null && m.sniff(Buffer.from('hello world!!!!')) === null);

  // 4. JPEG parsing: dims, sampling, components, needsDecode, quality, end, trailer, orientation, make
  {
    const tiffLE = mkExifTiff({ le: true, orientation: 6, make: 'Nikon Corp' });
    const tiffBE = mkExifTiff({ le: false, orientation: 8, make: 'Canon' });
    const stdLumaQ = Array(64).fill(10);
    const trailer = Buffer.from('SEFH-trailer-bytes-12345', 'latin1');
    const jpg420 = mkSyntheticJpeg({
      w: 1920, h: 1080,
      extraSegs: [Buffer.from([0xff, 0xff]), mkExifApp1(tiffLE)],
      dqt: mkDqt(0, stdLumaQ),
      trailer,
    });
    const dims = m.imageDims(jpg420);
    check('imageDims reads JPEG width/height across 0xFF fill', dims && dims.w === 1920 && dims.h === 1080, JSON.stringify(dims));
    check('jpegSampling detects 420', m.jpegSampling(jpg420) === '420', m.jpegSampling(jpg420));
    check('jpegComponents detects 3 components', m.jpegComponents(jpg420) === 3);
    check('jpegNeedsDecode is false for standard 8-bit Huffman 3-comp JPEG', !m.jpegNeedsDecode(jpg420));
    check('jpegQuality returns valid 1..100 estimate', m.jpegQuality(jpg420) >= 1 && m.jpegQuality(jpg420) <= 100, String(m.jpegQuality(jpg420)));
    check('jpegOrientation reads little-endian EXIF orientation=6', m.jpegOrientation(jpg420) === 6);
    check('exifMake reads little-endian Make', m.exifMake(m.metaSegmentsFromJpeg(jpg420)) === 'Nikon Corp');
    check('jpegTrailer extracts trailing data after EOI', m.jpegTrailer(jpg420) && m.jpegTrailer(jpg420).equals(trailer));

    const jpgBE = mkSyntheticJpeg({ w: 800, h: 600, extraSegs: [mkExifApp1(tiffBE)] });
    check('jpegOrientation reads big-endian EXIF orientation=8', m.jpegOrientation(jpgBE) === 8);
    check('exifMake reads big-endian Make', m.exifMake(m.metaSegmentsFromJpeg(jpgBE)) === 'Canon');

    // exifUpright on both LE and BE
    const upLE = m.exifUpright(m.metaSegmentsFromJpeg(jpg420), 6);
    const upBE = m.exifUpright(m.metaSegmentsFromJpeg(jpgBE), 8);
    const rebuiltLE = Buffer.concat([Buffer.from([0xff, 0xd8]), ...upLE.map((s) => s.buf), Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])]);
    const rebuiltBE = Buffer.concat([Buffer.from([0xff, 0xd8]), ...upBE.map((s) => s.buf), Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])]);
    check('exifUpright resets LE and BE orientation to 1', m.jpegOrientation(rebuiltLE) === 1 && m.jpegOrientation(rebuiltBE) === 1);

    // 444, 422, gray, CMYK, arithmetic
    const jpg444 = mkSyntheticJpeg({ comps: [[1, 1, 1, 0], [2, 1, 1, 1], [3, 1, 1, 1]] });
    const jpg422 = mkSyntheticJpeg({ comps: [[1, 2, 1, 0], [2, 1, 1, 1], [3, 1, 1, 1]] });
    const jpgGray = mkSyntheticJpeg({ comps: [[1, 1, 1, 0]] });
    const jpgCmyk = mkSyntheticJpeg({ comps: [[1, 1, 1, 0], [2, 1, 1, 1], [3, 1, 1, 1], [4, 1, 1, 1]] });
    const jpgArith = mkSyntheticJpeg({ sof: 0xc9 });
    check('jpegSampling distinguishes 444/422/gray', m.jpegSampling(jpg444) === '444' && m.jpegSampling(jpg422) === '422' && m.jpegSampling(jpgGray) === 'gray');
    check('jpegComponents detects CMYK (4)', m.jpegComponents(jpgCmyk) === 4);
    check('jpegNeedsDecode detects arithmetic-coded JPEG (SOF9)', !!m.jpegNeedsDecode(jpgArith));
  }

  // 5. addComment, optimizedBy, transplantJpegMetadata
  {
    const base = mkSyntheticJpeg({ extraSegs: [mkExifApp1(mkExifTiff({ make: 'Sony' }))] });
    const bare = mkSyntheticJpeg();
    const withCom = m.addComment(bare, `PixelPress ${PKG.version} (Jpegli d 1.60)`);
    check('optimizedBy detects PixelPress COM marker', m.optimizedBy(withCom) === 'PixelPress', String(m.optimizedBy(withCom)));
    check('optimizedBy returns null on unmarked JPEG', m.optimizedBy(bare) === null);
    const transplanted = m.transplantJpegMetadata(m.metaSegmentsFromJpeg(base), bare);
    check('transplantJpegMetadata transfers EXIF Make', m.exifMake(m.metaSegmentsFromJpeg(transplanted)) === 'Sony');
  }

  // 6. extractMpf / attachMpf round-trip
  {
    const primary = mkSyntheticJpeg({ w: 640, h: 480 });
    const secondary = mkSyntheticJpeg({ w: 320, h: 240 });
    // Build a valid MPF APP2 segment (little-endian TIFF: header(8) + IFD(2 + 12 + 4) + 2 MP entries(32))
    const mpTiff = Buffer.alloc(8 + 18 + 32);
    mpTiff.write('II', 0, 'latin1'); mpTiff.writeUInt16LE(42, 2); mpTiff.writeUInt32LE(8, 4);
    mpTiff.writeUInt16LE(1, 8); // 1 IFD entry
    mpTiff.writeUInt16LE(0xb002, 10); mpTiff.writeUInt16LE(7, 12); mpTiff.writeUInt32LE(32, 14); mpTiff.writeUInt32LE(26, 18);
    const mpfSeg = mkJpegSeg(0xe2, Buffer.concat([Buffer.from('MPF\0', 'latin1'), mpTiff]));
    const attached = m.attachMpf(primary, { seg: mpfSeg, le: true, entOff: 26, count: 2, secondaries: [secondary] });
    const extracted = m.extractMpf(attached);
    check('attachMpf + extractMpf round-trips secondary image byte-for-byte',
      !!(extracted && !extracted.invalid && extracted.secondaries.length === 1 && extracted.secondaries[0].equals(secondary)),
      extracted ? `invalid=${extracted.invalid} count=${extracted.secondaries && extracted.secondaries.length}` : 'null');
    // Re-attaching extracted mpf onto a different primary also round-trips
    const primary2 = mkSyntheticJpeg({ w: 800, h: 600, extraSegs: [mkExifApp1(mkExifTiff({ make: 'Apple' }))] });
    const reattached = m.attachMpf(primary2, extracted);
    const extracted2 = m.extractMpf(reattached);
    check('extractMpf -> attachMpf -> extractMpf preserves secondary on resized primary',
      !!(extracted2 && !extracted2.invalid && extracted2.secondaries.length === 1 && extracted2.secondaries[0].equals(secondary)));
  }

  // 7. jpegCheckResult classifications
  check('jpegCheckResult classifies ok/damaged/truncated/quirk',
    m.jpegCheckResult({ code: 0, err: '' }) === 'ok' &&
    m.jpegCheckResult({ code: 2, err: 'Premature end of JPEG file' }) === 'truncated' &&
    m.jpegCheckResult({ code: 2, err: 'Corrupt JPEG data: bad Huffman code' }) === 'damaged' &&
    m.jpegCheckResult({ code: 2, err: 'Invalid SOS parameters for sequential JPEG' }) === 'quirk'
  );

  // 8. PNG helpers
  {
    const pngRgba = mkPng(32, 16, 6);
    const pngGa = mkPng(32, 16, 4);
    const pngRgb = mkPng(32, 16, 2);
    const d = m.imageDims(pngRgba);
    check('imageDims reads PNG IHDR dimensions', d && d.w === 32 && d.h === 16, JSON.stringify(d));
    check('pngHasAlpha true for RGBA/GA, false for RGB', m.pngHasAlpha(pngRgba) && m.pngHasAlpha(pngGa) && !m.pngHasAlpha(pngRgb));
    const pngIcc = mkPng(8, 8, 2, [mkPngChunk('iCCP', Buffer.concat([Buffer.from('p\0\0', 'latin1'), zlib.deflateSync(Buffer.from('icc'))]))]);
    check('pngHasIcc true with iCCP, false without', m.pngHasIcc(pngIcc) && !m.pngHasIcc(pngRgb));
  }

  // 9. jpegliProgLevel & outDirFor
  check('jpegliProgLevel handles auto/explicit/progressive:false',
    m.jpegliProgLevel({ speed: 'instant', progressive: true, progressiveLevel: 'auto' }) === '1' &&
    m.jpegliProgLevel({ speed: 'balanced', progressive: true, progressiveLevel: 'auto' }) === '2' &&
    m.jpegliProgLevel({ speed: 'balanced', progressive: false, progressiveLevel: 2 }) === '0' &&
    m.jpegliProgLevel({ speed: 'instant', progressive: true, progressiveLevel: 'smallest' }) === '2'
  );
  const outRoot = path.resolve(os.tmpdir(), 'pp-out-root');
  check('outDirFor preserves safe subdir', m.outDirFor(outRoot, { path: path.join(outRoot, 'a.jpg'), rel: path.join('trip', 'day1') }, { outputMode: 'folder' }) === path.join(outRoot, 'trip', 'day1'));
  check('outDirFor blocks path traversal and absolute rel outside outRoot',
    m.outDirFor(outRoot, { path: path.join(outRoot, 'a.jpg'), rel: '../../etc/passwd' }, { outputMode: 'folder' }) === outRoot &&
    m.outDirFor(outRoot, { path: path.join(outRoot, 'a.jpg'), rel: path.resolve(os.tmpdir(), 'abs') }, { outputMode: 'folder' }) === outRoot);
  check('outDirFor returns outRoot when keepStructure is false or outputMode is sub',
    m.outDirFor(outRoot, { path: path.join(outRoot, 'a.jpg'), rel: 'trip' }, { outputMode: 'folder', keepStructure: false }) === outRoot &&
    m.outDirFor(null, { path: path.join(outRoot, 'a.jpg'), rel: 'trip' }, { outputMode: 'sub' }) === null);

  // 10. parseCli edge cases
  {
    const parsed = m.parseCli(['img.jpg', '--speed', 'balanced', '--quality', '88', '--pack', 'faster', '--jobs', '4', '--min-saving', '10', '--skip-below', '70', '--no-rotate', '--quiet', '--no-sandbox']);
    check('parseCli parses all valid flags and ignores Electron --no-sandbox',
      parsed.opts.speed === 'balanced' && parsed.opts.target === 88 && parsed.opts.progressiveLevel === 1 &&
      parsed.opts.threads === 4 && parsed.opts.minSavings === 10 && parsed.opts.skipBelowQuality === 70 &&
      parsed.opts.autoRotate === false && parsed.quiet === true && parsed.paths.length === 1);
    check('parseCli supports --help', m.parseCli(['--help']).help === true);
    for (const bad of [
      ['--quality', '59'], ['--quality', '96'], ['--quality', 'abc'],
      ['--jobs', '0'], ['--jobs', '65'],
      ['--min-saving', '-1'], ['--min-saving', '51'],
      ['--skip-below', '96'],
      ['--speed', 'ludicrous'], ['--pack', 'ultra'],
      ['--out'], ['--report'], ['--unknown-flag'],
      ['a.jpg', '--out', 'o', '--replace'],
    ]) {
      let threw = false;
      try { m.parseCli(bad); } catch { threw = true; }
      check(`parseCli rejects [${bad.join(' ')}]`, threw);
    }
  }

  // 11. msToFiletime & parseRecycleInfo (v2 and malformed)
  {
    const ft = m.msToFiletime(Date.UTC(2024, 0, 1, 0, 0, 0));
    check('msToFiletime produces positive BigInt/string', BigInt(ft) > 130000000000000000n, String(ft));

    const testPath = 'C:\\Photos\\test.jpg';
    const u16 = Buffer.from(testPath + '\0', 'utf16le');
    const v2 = Buffer.alloc(28 + u16.length);
    v2.writeBigInt64LE(2n, 0);
    v2.writeBigInt64LE(123456n, 8);
    v2.writeBigInt64LE((BigInt(Date.UTC(2025, 0, 1)) + 11644473600000n) * 10000n, 16);
    v2.writeInt32LE(u16.length / 2, 24);
    u16.copy(v2, 28);
    const info = m.parseRecycleInfo(v2);
    check('parseRecycleInfo parses v2 $I header', info && info.path === testPath && info.size === 123456);
    check('parseRecycleInfo rejects truncated buffer safely', m.parseRecycleInfo(Buffer.alloc(10)) === null);
  }

  // 12. memEstimate & MEM / SLOTS sanity
  {
    const estInst = m.memEstimate({ w: 4000, h: 3000 }, 'instant');
    const estBal = m.memEstimate({ w: 4000, h: 3000 }, 'balanced');
    const estNull = m.memEstimate(null, 'instant');
    check('memEstimate returns positive byte estimate and scales with speed',
      Number.isFinite(estInst) && estInst > 0 && estBal > estInst && estNull > 0,
      `instant=${estInst} balanced=${estBal}`);
    check('MEM and SLOTS are exported objects/values', m.MEM != null && m.SLOTS != null);
  }

  // 13. 1.0.2 all-candidates-rejected fallback in compressOne (keep original or lossless repack, not error)
  {
    const realCodecs = require(path.join(ROOT, 'src', 'engine', 'codecs.js'));
    const realSafety = require(path.join(ROOT, 'src', 'engine', 'safety.js'));
    const pipelinePath = require.resolve(path.join(ROOT, 'src', 'engine', 'pipeline.js'));
    const savedPipeline = require.cache[pipelinePath];
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-reject-test-'));

    let nextBuild = null;
    let nextRepack = null;
    let repackCalled = 0;

    const prevLoad = Module._load;
    Module._load = function (req, parent, isMain) {
      if (parent && parent.filename === pipelinePath) {
        if (req === './codecs') {
          return {
            ...realCodecs,
            buildCandidates: async (file, opts, onStage) => nextBuild(file, opts, onStage),
            losslessRepack: async (src, tmp, opts) => { repackCalled++; return nextRepack ? nextRepack(src, tmp, opts) : null; },
          };
        }
        if (req === './safety') {
          return {
            ...realSafety,
            verifyOutput: async () => {},
          };
        }
      }
      return prevLoad.call(this, req, parent, isMain);
    };

    try {
      delete require.cache[pipelinePath];
      const isolatedPipeline = require(pipelinePath);

      const hiQ = Array(64).fill(2);
      const srcJpg = path.join(tmpRoot, 'bw.jpg');
      const jpgBuf = Buffer.concat([mkSyntheticJpeg({ w: 640, h: 480, dqt: mkDqt(0, hiQ) }), Buffer.alloc(1024, 0xaa)]);
      fs.writeFileSync(srcJpg, jpgBuf);
      const jpgFile = { path: srcJpg, size: jpgBuf.length };

      // 13a. All candidates rejected in 'sub' mode (no lossless saving) -> kept original with note, ok: true
      nextRepack = null;
      repackCalled = 0;
      nextBuild = async () => ({
        ctx: { isHeic: false, dims: { w: 640, h: 480 } },
        tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'pp-rej-work-')),
        ext: '.jpg',
        candidates: [],
        errors: ['Jpegli d 0.50: Butteraugli 4.20 > 2.5 - rejected'],
        winner: null,
      });
      const rKept = await isolatedPipeline.compressOne(
        jpgFile,
        { speed: 'balanced', outputMode: 'sub', keepDates: false, losslessFallback: false },
        null,
        () => {}
      );
      check('1.0.2: all candidates rejected keeps original in sub mode (ok: true, not error)',
        rKept.ok === true && rKept.keptOriginal === true && rKept.winner === null &&
        typeof rKept.dest === 'string' && fs.existsSync(rKept.dest) &&
        Array.isArray(rKept.errors) && /No result passed the quality check/.test(rKept.errors[0]) &&
        rKept.errors.some((e) => /- rejected$/.test(e)) && repackCalled === 0,
        JSON.stringify({ ok: rKept.ok, kept: rKept.keptOriginal, errs: rKept.errors }));

      // 13b. All candidates rejected in 'overwrite' mode -> kept original in place
      const rOver = await isolatedPipeline.compressOne(
        jpgFile,
        { speed: 'balanced', outputMode: 'overwrite', keepDates: false, losslessFallback: false },
        null,
        () => {}
      );
      check('1.0.2: all candidates rejected keeps original in overwrite mode',
        rOver.ok === true && rOver.keptOriginal === true && rOver.dest === srcJpg && rOver.newSize === jpgFile.size);

      // 13c. All candidates rejected on JPEG with lossless repack saving >= 2% -> repacked losslessly with note
      const repackedBuf = mkSyntheticJpeg({ w: 640, h: 480, dqt: mkDqt(0, hiQ) });
      repackCalled = 0;
      nextRepack = async (_src, tmp) => {
        fs.writeFileSync(path.join(tmp, 'll.jpg'), repackedBuf);
        return { file: 'll.jpg', size: repackedBuf.length, dims: { w: 640, h: 480 } };
      };
      const rRepack = await isolatedPipeline.compressOne(
        jpgFile,
        { speed: 'balanced', outputMode: 'sub', keepDates: false, losslessFallback: true, minLosslessSavings: 2 },
        null,
        () => {}
      );
      check('1.0.2: all candidates rejected on JPEG losslessly repacks when saving >= 2%',
        rRepack.ok === true && rRepack.keptOriginal === false && rRepack.lossless === true &&
        rRepack.winner && rRepack.winner.key === 'lossless' && rRepack.newSize === repackedBuf.length &&
        repackCalled === 1 && fs.existsSync(rRepack.dest) &&
        rRepack.errors.some((e) => /Repacked without any pixel change/.test(e)) &&
        !rRepack.errors.some((e) => /original kept/.test(e)),
        JSON.stringify({ ok: rRepack.ok, lossless: rRepack.lossless, errs: rRepack.errors }));

      // 13d. Mixed skipped + rejected -> still kept original, not error
      nextRepack = null;
      nextBuild = async () => ({
        ctx: { isHeic: false, dims: { w: 640, h: 480 } },
        tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'pp-rej-work-')),
        ext: '.jpg',
        candidates: [],
        errors: ['MozJPEG: skipped (PNG has a colour profile)', 'Jpegli d 0.50: Butteraugli 3.10 > 2.5 - rejected'],
        winner: null,
      });
      const rMixed = await isolatedPipeline.compressOne(
        jpgFile,
        { speed: 'balanced', outputMode: 'overwrite', keepDates: false, losslessFallback: false },
        null,
        () => {}
      );
      check('1.0.2: mixed skipped + rejected keeps original (ok: true)',
        rMixed.ok === true && rMixed.keptOriginal === true);

      // 13e. HEIC all candidates rejected -> kept original without calling losslessRepack
      const srcHeic = path.join(tmpRoot, 'photo.heic');
      fs.writeFileSync(srcHeic, ftyp('heic'));
      repackCalled = 0;
      nextBuild = async () => ({
        ctx: { isHeic: true, dims: { w: 640, h: 480 } },
        tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'pp-rej-work-')),
        ext: '.heic',
        candidates: [],
        errors: ['Jpegli d 0.50: Butteraugli 4.50 > 2.5 - rejected'],
        winner: null,
      });
      const rHeic = await isolatedPipeline.compressOne(
        { path: srcHeic, size: 16 },
        { speed: 'balanced', outputMode: 'sub', keepDates: false, losslessFallback: true },
        null,
        () => {}
      );
      check('1.0.2: HEIC all rejected keeps original without JPEG lossless repack',
        rHeic.ok === true && rHeic.keptOriginal === true && repackCalled === 0 && fs.existsSync(rHeic.dest));

      // 13f. Technical failure (even alongside a rejection) -> still returns ok: false
      nextBuild = async () => ({
        ctx: { isHeic: false, dims: { w: 640, h: 480 } },
        tmp: fs.mkdtempSync(path.join(os.tmpdir(), 'pp-rej-work-')),
        ext: '.jpg',
        candidates: [],
        errors: ['Jpegli d 0.50: Butteraugli 4.20 > 2.5 - rejected', 'MozJPEG: encoder exited with code 1'],
        winner: null,
      });
      const rErr = await isolatedPipeline.compressOne(
        jpgFile,
        { speed: 'balanced', outputMode: 'sub', keepDates: false, losslessFallback: false },
        null,
        () => {}
      );
      check('1.0.2: technical encoder failure still returns ok: false',
        rErr.ok === false && /encoder exited with code 1/.test(rErr.error || ''),
        JSON.stringify(rErr));
    } finally {
      Module._load = prevLoad;
      if (savedPipeline) require.cache[pipelinePath] = savedPipeline;
      else delete require.cache[pipelinePath];
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
