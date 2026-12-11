// Standalone regression tests for bug-audit fixes (no external encoder binaries or corpus required).
// Run: node tests/audit_fixes_test.js
'use strict';
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

let trashBehavior = async (p) => { fs.rmSync(p, { force: true }); };
const fakeElectron = {
  app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {}, getVersion: () => '1.0.0', getPath: () => os.tmpdir() },
  BrowserWindow: function () {},
  ipcMain: { handle() {} },
  dialog: {},
  shell: { trashItem: (p) => trashBehavior(p) },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
};
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? fakeElectron : origLoad.call(this, req, ...rest); };
process.env.PIXELPRESS_TEST = '1';

const m = require('../src/main.js');
const heic = require('../src/heic.js');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
}

function mkPngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
}
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function mkIhdr(ct = 2) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(2, 0); d.writeUInt32BE(2, 4); d[8] = 8; d[9] = ct;
  return mkPngChunk('IHDR', d);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-audit-test-'));
  try {
    // 1. parseCli: --out and --replace conflict in either order
    for (const bad of [['a.jpg', '--out', 'x', '--replace'], ['a.jpg', '--replace', '--out', 'x']]) {
      let threw = false;
      try { m.parseCli(bad); } catch { threw = true; }
      check(`parseCli rejects ${bad.slice(1).join(' ')}`, threw);
    }
    check('parseCli rounds fractional --jobs', m.parseCli(['a.jpg', '--jobs', '2.6']).opts.threads === 3);

    // 2. cleanStaleTemp: preserves active PID dirs & non-directory exit files, removes dead PID dirs
    {
      const liveDir = path.join(os.tmpdir(), `pixelpress-${process.pid}-auditlive`);
      const deadDir = path.join(os.tmpdir(), 'pixelpress-99999999-auditdead');
      const exitFile = path.join(os.tmpdir(), 'pixelpress-exit-audittest.txt');
      fs.mkdirSync(liveDir, { recursive: true });
      fs.mkdirSync(deadDir, { recursive: true });
      fs.writeFileSync(exitFile, '0');
      try {
        m.cleanStaleTemp();
        check('cleanStaleTemp preserves active PID folder', fs.existsSync(liveDir));
        check('cleanStaleTemp preserves non-directory exit file', fs.existsSync(exitFile));
        check('cleanStaleTemp removes dead PID folder', !fs.existsSync(deadDir));
      } finally {
        fs.rmSync(liveDir, { recursive: true, force: true });
        fs.rmSync(deadDir, { recursive: true, force: true });
        fs.rmSync(exitFile, { force: true });
      }
    }

    // 3. expandPaths: deduplication & cycle safety
    {
      const d = path.join(tmp, 'exp');
      const sub = path.join(d, 'sub');
      fs.mkdirSync(sub, { recursive: true });
      const f = path.join(sub, 'photo.jpg');
      fs.writeFileSync(f, 'x');
      const res = await m.expandPaths([d, f, sub, f]);
      check('expandPaths deduplicates overlapping paths', res.length === 1 && res[0].path.toLowerCase() === f.toLowerCase(), `got ${res.length}`);
      // Test symlink cycle if OS permits creating directory symlinks/junctions
      const link = path.join(sub, 'loop');
      let linked = false;
      try { fs.symlinkSync(d, link, process.platform === 'win32' ? 'junction' : 'dir'); linked = true; } catch {}
      if (linked) {
        const resCycle = await m.expandPaths([d]);
        check('expandPaths avoids symlink/junction infinite recursion', resCycle.length === 1, `got ${resCycle.length}`);
      }
    }

    // 4. pngHasAlpha & pngHasIcc: chunk-aware, no false positives
    {
      const noAlphaNoIcc = Buffer.concat([
        PNG_SIG, mkIhdr(2),
        mkPngChunk('tEXt', Buffer.from('comment\0contains tRNS inside text', 'latin1')),
        mkPngChunk('IDAT', Buffer.from('random iCCP bytes in IDAT', 'latin1')),
        mkPngChunk('IEND', Buffer.alloc(0)),
      ]);
      check('pngHasAlpha ignores tRNS bytes inside tEXt chunk', !m.pngHasAlpha(noAlphaNoIcc));
      check('pngHasIcc ignores iCCP bytes inside IDAT chunk', !m.pngHasIcc(noAlphaNoIcc));

      const withTrnsIcc = Buffer.concat([
        PNG_SIG, mkIhdr(3),
        mkPngChunk('iCCP', Buffer.concat([Buffer.from('p\0\0', 'latin1'), zlib.deflateSync(Buffer.from('icc'))])),
        mkPngChunk('tRNS', Buffer.from([0])),
        mkPngChunk('IDAT', Buffer.alloc(4)),
        mkPngChunk('IEND', Buffer.alloc(0)),
      ]);
      check('pngHasAlpha detects real tRNS chunk', m.pngHasAlpha(withTrnsIcc));
      check('pngHasIcc detects real iCCP chunk', m.pngHasIcc(withTrnsIcc));
    }

    // 5. pngMetaSegments: extracts post-IDAT eXIf & XMP and survives corrupt zTXt
    {
      const tiff = Buffer.from('II*\0\x08\0\0\0\0\0\0\0\0\0', 'latin1');
      const xmp = Buffer.from('<x:xmpmeta/>', 'latin1');
      const png = Buffer.concat([
        PNG_SIG, mkIhdr(2),
        mkPngChunk('zTXt', Buffer.from('Raw profile type exif\0\0NOT_VALID_ZLIB', 'latin1')),
        mkPngChunk('IDAT', Buffer.alloc(4)),
        mkPngChunk('eXIf', tiff),
        mkPngChunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0', 'latin1'), xmp])),
        mkPngChunk('IEND', Buffer.alloc(0)),
      ]);
      const segs = m.pngMetaSegments(png);
      const hasExif = segs.some((s) => s.marker === 0xe1 && s.buf.toString('latin1', 4, 10) === 'Exif\0\0');
      const hasXmp = segs.some((s) => s.marker === 0xe1 && s.buf.toString('latin1', 4, 33) === 'http://ns.adobe.com/xap/1.0/\0');
      check('pngMetaSegments extracts post-IDAT eXIf despite earlier bad zTXt', hasExif);
      check('pngMetaSegments extracts post-IDAT XMP iTXt', hasXmp);
    }

    // 6. exifUpright: resets Orientation=1 even if IFD1 next-offset is truncated
    {
      const tiff = Buffer.alloc(22); // header(8) + count(2) + 1 entry(12) — missing 4-byte IFD1 next-offset
      tiff.write('II', 0, 'latin1'); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4);
      tiff.writeUInt16LE(1, 8);
      tiff.writeUInt16LE(0x0112, 10); tiff.writeUInt16LE(3, 12); tiff.writeUInt32LE(1, 14); tiff.writeUInt16LE(6, 18);
      const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
      const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, body.length + 2]), body]);
      const outSegs = m.exifUpright([{ marker: 0xe1, buf: app1 }], 6);
      const jpg = Buffer.concat([Buffer.from([0xff, 0xd8]), outSegs[0].buf, Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])]);
      check('exifUpright keeps Orientation=1 when IFD1 pointer is truncated', m.jpegOrientation(jpg) === 1);
    }

    // 7. fixContainerLengths: attribute AND child-element XMP syntax
    {
      const xmpText = 'http://ns.adobe.com/xap/1.0/\0<rdf:Seq>' +
        '<rdf:li Item:Semantic="GainMap" Item:Length="100"/>' +
        '<rdf:li><Item:Semantic>Depth</Item:Semantic><Item:Length>200</Item:Length></rdf:li>' +
        '</rdf:Seq>';
      const body = Buffer.from(xmpText, 'latin1');
      const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(body.length + 2, 2);
      const res = m.fixContainerLengths([{ marker: 0xe1, buf: Buffer.concat([h, body]) }], [Buffer.alloc(333), Buffer.alloc(444)]);
      const out = res[0].buf.subarray(4).toString('latin1');
      check('fixContainerLengths updates attribute and element Item:Length', out.includes('Item:Length="333"') && out.includes('<Item:Length>444</Item:Length>'), out);
    }

    // 8. extractApp14 & spliceApp14
    {
      const app14 = Buffer.from([0xff, 0xee, 0, 14, 0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 2]);
      const srcJpg = Buffer.concat([Buffer.from([0xff, 0xd8]), app14, Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])]);
      const bareJpg = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
      const extracted = m.extractApp14(srcJpg);
      const spliced = m.spliceApp14(bareJpg, extracted);
      check('extractApp14/spliceApp14 preserves Adobe APP14 marker', extracted.length === 1 && m.extractApp14(spliced).length === 1);
    }

    // 9. journalRecover: completes overwrite entry if crash happened before ev:'trashed'
    {
      const jFile = path.join(tmp, 'crash.log');
      const src = path.join(tmp, 'gone.jpg');
      const part = src + '.pixelpress-part';
      fs.writeFileSync(part, 'verified-data');
      process.env.PIXELPRESS_JOURNAL = jFile;
      m.journalStart(1);
      m.journalLog({ ev: 'part', src, dest: src, part, overwrite: true });
      const rec = m.journalRecover();
      delete process.env.PIXELPRESS_JOURNAL;
      check('journalRecover finishes overwrite when original already gone before trashed log', rec && rec.finished === 1 && fs.existsSync(src) && !fs.existsSync(part), JSON.stringify(rec));
    }

    // 10. heic: encodePNG / encodePNGraw embed eXIf & XMP, and heifMetadata reads iloc method 1 (idat)
    {
      const tiff = Buffer.from('II*\0\x08\0\0\0\0\0\0\0\0\0', 'latin1');
      const xmp = Buffer.from('<x:xmpmeta/>', 'latin1');
      const p1 = heic.encodePNGraw(2, 2, 3, Buffer.alloc(12), null, 0, { exifTiff: tiff, xmp });
      const segs = m.pngMetaSegments(p1);
      check('encodePNGraw embeds eXIf and XMP readable by pngMetaSegments', segs.length === 2, `got ${segs.length}`);

      // Build minimal ISOBMFF meta box with Exif item stored in idat (iloc method = 1)
      const box = (type, body) => {
        const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length, 0); h.write(type, 4, 'latin1');
        return Buffer.concat([h, body]);
      };
      const infe = box('infe', Buffer.concat([Buffer.from([2, 0, 0, 0, 0, 1, 0, 0]), Buffer.from('Exif', 'latin1')]));
      const iinf = box('iinf', Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1]), infe]));
      const exifPayload = Buffer.concat([Buffer.from([0, 0, 0, 0]), tiff]);
      const idat = box('idat', exifPayload);
      // iloc v1: offSize=4, lenSize=4, baseSize=0, idxSize=0; item_count=1; item_id=1; method=1; dref=0; extent_count=1; off=0; len=exifPayload.length
      const ilocBody = Buffer.alloc(4 + 2 + 2 + 2 + 2 + 2 + 2 + 4 + 4);
      ilocBody[0] = 1; // version 1
      ilocBody[4] = 0x44; ilocBody[5] = 0x00;
      ilocBody.writeUInt16BE(1, 6); // item_count
      ilocBody.writeUInt16BE(1, 8); // item_id
      ilocBody.writeUInt16BE(1, 10); // construction_method = 1 (idat)
      ilocBody.writeUInt16BE(0, 12); // data_ref_index
      ilocBody.writeUInt16BE(1, 14); // extent_count
      ilocBody.writeUInt32BE(0, 16); // extent_offset
      ilocBody.writeUInt32BE(exifPayload.length, 20); // extent_length
      const iloc = box('iloc', ilocBody);
      const meta = box('meta', Buffer.concat([Buffer.alloc(4), iinf, iloc, idat]));
      const hm = heic.heifMetadata(meta);
      check('heifMetadata extracts EXIF from idat (iloc method 1)', hm.exif && hm.exif.equals(tiff));
    }

    // 11. placeOutput standalone isolation & accurate post-trash rename failure message
    {
      const src = path.join(tmp, 'src.jpg');
      const finalTmp = path.join(tmp, 'final.jpg');
      const destDirAsConflict = path.join(tmp, 'dest_conflict.jpg');
      fs.writeFileSync(src, 'original');
      fs.writeFileSync(finalTmp, 'optimized');
      fs.mkdirSync(destDirAsConflict); // causes rename(part, dest) to fail after src is trashed
      let errMsg = '';
      try {
        await m.placeOutput(finalTmp, destDirAsConflict, src, { outputMode: 'overwrite', keepDates: false }, fs.statSync(src), { standalone: true, releaseReserved: false });
      } catch (e) { errMsg = e.message; }
      check('placeOutput does not claim "original untouched" when rename fails after trash', /Recycle Bin/i.test(errMsg) && !/original untouched/i.test(errMsg), errMsg);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
