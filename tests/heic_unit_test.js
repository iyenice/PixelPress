// Standalone unit tests for src/heic.js: ISOBMFF bounds, iref cdsc, truncated boxes,
// oversized dimensions, resetOrientation (SHORT/LONG LE/BE & malformed), and PNG/CRC output.
// Run: node tests/heic_unit_test.js
'use strict';
const Module = require('module');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');

// Controlled libheif-js stub so heicToPng can be tested deterministically without WASM or corpus files
let mockDecodeBehavior = null;
const mockLibheif = {
  HeifDecoder: function HeifDecoder() {
    this.decode = (buf) => {
      if (mockDecodeBehavior) return mockDecodeBehavior(buf);
      return [];
    };
  },
};
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'libheif-js/wasm-bundle') return mockLibheif;
  return origLoad.call(this, req, ...rest);
};

const heic = require(path.join(ROOT, 'src', 'heic.js'));

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
}

// ---------------- ISOBMFF & TIFF helpers ----------------
function box(type, body) {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + body.length, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, body]);
}
function fullBox(type, version, flags, body) {
  const vf = Buffer.alloc(4);
  vf[0] = version;
  vf.writeUIntBE(flags & 0xffffff, 1, 3);
  return box(type, Buffer.concat([vf, body]));
}
function mkPitm(id, version = 0) {
  const b = Buffer.alloc(version === 0 ? 2 : 4);
  if (version === 0) b.writeUInt16BE(id, 0); else b.writeUInt32BE(id, 0);
  return fullBox('pitm', version, 0, b);
}
function mkInfe(id, itemType, version = 2) {
  const idBuf = Buffer.alloc(version === 2 ? 2 : 4);
  if (version === 2) idBuf.writeUInt16BE(id, 0); else idBuf.writeUInt32BE(id, 0);
  return fullBox('infe', version, 0, Buffer.concat([idBuf, Buffer.alloc(2), Buffer.from(itemType, 'latin1')]));
}
function mkIinf(infes, version = 0) {
  const cnt = Buffer.alloc(version === 0 ? 2 : 4);
  if (version === 0) cnt.writeUInt16BE(infes.length, 0); else cnt.writeUInt32BE(infes.length, 0);
  return fullBox('iinf', version, 0, Buffer.concat([cnt, ...infes]));
}
function mkIref(refs, version = 0) {
  // refs: [{ type: 'cdsc', from: id, to: [id1, ...] }]
  const parts = refs.map((r) => {
    const idSz = version === 0 ? 2 : 4;
    const b = Buffer.alloc(idSz + 2 + r.to.length * idSz);
    let p = 0;
    if (version === 0) b.writeUInt16BE(r.from, p); else b.writeUInt32BE(r.from, p);
    p += idSz;
    b.writeUInt16BE(r.to.length, p); p += 2;
    for (const t of r.to) {
      if (version === 0) b.writeUInt16BE(t, p); else b.writeUInt32BE(t, p);
      p += idSz;
    }
    return box(r.type, b);
  });
  return fullBox('iref', version, 0, Buffer.concat(parts));
}
function mkIloc(entries, version = 1) {
  // offSize=4, lenSize=4, baseSize=0, idxSize=0
  const hdr = Buffer.alloc(2 + (version < 2 ? 2 : 4));
  hdr[0] = 0x44; hdr[1] = 0x00;
  if (version < 2) hdr.writeUInt16BE(entries.length, 2); else hdr.writeUInt32BE(entries.length, 2);
  const items = entries.map((e) => {
    const parts = [];
    const idb = Buffer.alloc(version < 2 ? 2 : 4);
    if (version < 2) idb.writeUInt16BE(e.id, 0); else idb.writeUInt32BE(e.id, 0);
    parts.push(idb);
    if (version >= 1) { const mb = Buffer.alloc(2); mb.writeUInt16BE(e.method || 0, 0); parts.push(mb); }
    parts.push(Buffer.alloc(2)); // data_ref_index = 0
    const ecb = Buffer.alloc(2); ecb.writeUInt16BE(e.extents.length, 0); parts.push(ecb);
    for (const [off, len] of e.extents) {
      const eb = Buffer.alloc(8);
      eb.writeUInt32BE(off, 0);
      eb.writeUInt32BE(len, 4);
      parts.push(eb);
    }
    return Buffer.concat(parts);
  });
  return fullBox('iloc', version, 0, Buffer.concat([hdr, ...items]));
}
function mkTiff({ le = true, tagType = 3, orientation = 6, tagData = null } = {}) {
  const buf = Buffer.alloc(26);
  buf.write(le ? 'II' : 'MM', 0, 'latin1');
  if (le) {
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(8, 4);
    buf.writeUInt16LE(1, 8);
    buf.writeUInt16LE(0x0112, 10);
    buf.writeUInt16LE(tagType, 12);
    buf.writeUInt32LE(1, 14);
    if (tagData) tagData.copy(buf, 18);
    else if (tagType === 3) buf.writeUInt16LE(orientation, 18);
    else if (tagType === 4) buf.writeUInt32LE(orientation, 18);
  } else {
    buf.writeUInt16BE(42, 2);
    buf.writeUInt32BE(8, 4);
    buf.writeUInt16BE(1, 8);
    buf.writeUInt16BE(0x0112, 10);
    buf.writeUInt16BE(tagType, 12);
    buf.writeUInt32BE(1, 14);
    if (tagData) tagData.copy(buf, 18);
    else if (tagType === 3) buf.writeUInt16BE(orientation, 18);
    else if (tagType === 4) buf.writeUInt32BE(orientation, 18);
  }
  return buf;
}
function readTiffOrientation(tiff) {
  const le = tiff.toString('latin1', 0, 2) === 'II';
  const r16 = (o) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const r32 = (o) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const type = r16(12);
  return type === 4 ? r32(18) : r16(18);
}

// Independent PNG CRC-32 verification
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function verifyPngCrcs(png) {
  if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) return { ok: false, reason: 'bad sig' };
  let i = 8;
  const types = [];
  while (i + 12 <= png.length) {
    const len = png.readUInt32BE(i);
    if (i + 12 + len > png.length) return { ok: false, reason: 'truncated chunk' };
    const type = png.toString('latin1', i + 4, i + 8);
    const expected = crc32(png.subarray(i + 4, i + 8 + len));
    const actual = png.readUInt32BE(i + 8 + len);
    if (expected !== actual) return { ok: false, reason: `CRC mismatch in ${type}` };
    types.push(type);
    i += 12 + len;
  }
  return { ok: i === png.length && types[0] === 'IHDR' && types[types.length - 1] === 'IEND', types };
}

(async () => {
  // 1. Exports check
  for (const fn of ['heicToPng', 'heifMetadata', 'encodePNG', 'encodePNGraw', 'exifSegment']) {
    check(`heic.js exports ${fn}`, typeof heic[fn] === 'function');
  }

  // 2. iref cdsc: picks Exif linked to primary item (both iref v0 and v1), falls back to first Exif
  {
    const thumbTiff = mkTiff({ le: true, orientation: 3 });
    const primaryTiff = mkTiff({ le: false, orientation: 6 });
    const payload1 = Buffer.concat([Buffer.alloc(4), thumbTiff]);
    const payload2 = Buffer.concat([Buffer.alloc(4), primaryTiff]);
    const idat = box('idat', Buffer.concat([payload1, payload2]));

    for (const irefVer of [0, 1]) {
      const meta = fullBox('meta', 0, 0, Buffer.concat([
        mkPitm(10, irefVer),
        mkIinf([mkInfe(1, 'Exif', irefVer === 0 ? 2 : 3), mkInfe(2, 'Exif', irefVer === 0 ? 2 : 3), mkInfe(10, 'hvc1', irefVer === 0 ? 2 : 3)], irefVer),
        mkIref([{ type: 'cdsc', from: 2, to: [10] }], irefVer),
        mkIloc([
          { id: 1, method: 1, extents: [[0, payload1.length]] },
          { id: 2, method: 1, extents: [[payload1.length, payload2.length]] },
        ], irefVer === 0 ? 1 : 2),
        idat,
      ]));
      const res = heic.heifMetadata(meta);
      check(`heifMetadata iref cdsc (v${irefVer}) selects primary-linked Exif over earlier Exif`,
        !!(res.exif && res.exif.equals(primaryTiff)),
        res.exif ? res.exif.toString('latin1', 0, 2) : 'null');
    }

    // Fallback when no iref is present
    const metaNoIref = fullBox('meta', 0, 0, Buffer.concat([
      mkPitm(10, 0),
      mkIinf([mkInfe(1, 'Exif', 2), mkInfe(2, 'Exif', 2)], 0),
      mkIloc([
        { id: 1, method: 1, extents: [[0, payload1.length]] },
        { id: 2, method: 1, extents: [[payload1.length, payload2.length]] },
      ], 1),
      idat,
    ]));
    const resFallback = heic.heifMetadata(metaNoIref);
    check('heifMetadata falls back to first Exif when iref absent', !!(resFallback.exif && resFallback.exif.equals(thumbTiff)));
  }

  // 3. colr / ipma association: primary item's colr preferred over earlier colr, ignores nclx
  {
    const iccOther = Buffer.from('OTHER_ICC_PROFILE');
    const iccPrimary = Buffer.from('PRIMARY_P3_PROFILE');
    const colrNclx = box('colr', Buffer.concat([Buffer.from('nclx', 'latin1'), Buffer.alloc(7)]));
    const colrOther = box('colr', Buffer.concat([Buffer.from('prof', 'latin1'), iccOther]));
    const colrPrimary = box('colr', Buffer.concat([Buffer.from('rICC', 'latin1'), iccPrimary]));
    const ipco = box('ipco', Buffer.concat([colrNclx, colrOther, colrPrimary]));
    // ipma v0 flags=0: 1 entry, item_id=10, assoc_count=1, prop_index=3 (1-based -> colrPrimary)
    const ipmaBody = Buffer.from([0, 0, 0, 1, 0, 10, 1, 0x83]);
    const ipma = fullBox('ipma', 0, 0, ipmaBody);
    const iprp = box('iprp', Buffer.concat([ipco, ipma]));
    const meta = fullBox('meta', 0, 0, Buffer.concat([mkPitm(10, 0), iprp]));
    const res = heic.heifMetadata(meta);
    check('heifMetadata selects primary item rICC colr over earlier prof/nclx', !!(res.icc && res.icc.equals(iccPrimary)), res.icc ? res.icc.toString() : 'null');
  }

  // 4. Truncated & adversarial ISOBMFF boxes must never throw or hang
  {
    const adversarial = [
      ['empty buffer', Buffer.alloc(0)],
      ['short 4-byte buffer', Buffer.from([0, 0, 0, 4])],
      ['size=1 truncated 64-bit box', Buffer.from([0, 0, 0, 1, 0x6d, 0x65, 0x74, 0x61, 0, 0])],
      ['size < 8 invalid box', Buffer.from([0, 0, 0, 3, 0x6d, 0x65, 0x74, 0x61])],
      ['truncated meta fullbox', box('meta', Buffer.from([0, 0]))],
      ['truncated pitm', fullBox('meta', 0, 0, box('pitm', Buffer.from([0, 0, 0])))],
      ['truncated pitm v1', fullBox('meta', 0, 0, fullBox('pitm', 1, 0, Buffer.from([0, 1])))],
      ['truncated iinf + infe', fullBox('meta', 0, 0, fullBox('iinf', 0, 0, Buffer.concat([Buffer.from([0, 5]), box('infe', Buffer.from([2, 0, 0, 0, 0]))])))],
      ['iloc with huge item_count=0xffff in tiny box', fullBox('meta', 0, 0, fullBox('iloc', 1, 0, Buffer.from([0x44, 0x00, 0xff, 0xff, 0x00, 0x01])))],
      ['iloc with huge extent_count=0xffff', fullBox('meta', 0, 0, fullBox('iloc', 1, 0, Buffer.from([0x44, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff])))],
      ['ipma with huge entry_count=0x00ffffff', fullBox('meta', 0, 0, Buffer.concat([mkPitm(1, 0), box('iprp', Buffer.concat([box('ipco', Buffer.alloc(0)), fullBox('ipma', 0, 0, Buffer.from([0x00, 0xff, 0xff, 0xff, 0, 1]))]))]))],
      ['iref with truncated cdsc', fullBox('meta', 0, 0, fullBox('iref', 0, 0, box('cdsc', Buffer.from([0, 1, 0, 50]))))],
      ['colr shorter than 4 bytes', fullBox('meta', 0, 0, box('iprp', box('ipco', box('colr', Buffer.from('pr', 'latin1')))))],
    ];
    let allSafe = true;
    const failed = [];
    for (const [label, buf] of adversarial) {
      try {
        const r = heic.heifMetadata(buf);
        if (!r || typeof r !== 'object') { allSafe = false; failed.push(label); }
      } catch (e) {
        allSafe = false; failed.push(`${label}: ${e.message}`);
      }
    }
    check('heifMetadata safely survives all 13 truncated/adversarial boxes', allSafe, failed.join('; '));
  }

  // 5. Oversized / invalid dimensions in heicToPng + free() called on every image
  {
    for (const [label, w, h] of [
      ['zero width', 0, 100],
      ['negative height', 100, -5],
      ['NaN width', NaN, 100],
      ['oversized 20000x20000 (>200MP)', 20000, 20000],
    ]) {
      let freed = 0;
      mockDecodeBehavior = () => [
        { get_width: () => w, get_height: () => h, display() {}, free() { freed++; } },
        { get_width: () => 10, get_height: () => 10, display() {}, free() { freed++; } },
      ];
      let threw = false;
      try { await heic.heicToPng(Buffer.alloc(0)); } catch { threw = true; }
      check(`heicToPng rejects ${label} and frees all images`, threw && freed === 2, `threw=${threw} freed=${freed}`);
    }
  }

  // 6. resetOrientation (SHORT/LONG, LE/BE, malformed) tested directly if exported AND via heicToPng
  {
    const mkValidHeicWithTiff = (tiff) => {
      const payload = Buffer.concat([Buffer.alloc(4), tiff]);
      return fullBox('meta', 0, 0, Buffer.concat([
        mkPitm(10, 0),
        mkIinf([mkInfe(1, 'Exif', 2)], 0),
        mkIloc([{ id: 1, method: 1, extents: [[0, payload.length]] }], 1),
        box('idat', payload),
      ]));
    };

    mockDecodeBehavior = () => [{
      get_width: () => 2,
      get_height: () => 2,
      display({ data }, cb) {
        for (let i = 0; i < data.length; i += 4) { data[i] = 100; data[i + 1] = 150; data[i + 2] = 200; data[i + 3] = 255; }
        cb({ data });
      },
      free() {},
    }];

    for (const [label, opts] of [
      ['LE SHORT orient=6', { le: true, tagType: 3, orientation: 6 }],
      ['BE SHORT orient=8', { le: false, tagType: 3, orientation: 8 }],
      ['LE LONG orient=6', { le: true, tagType: 4, orientation: 6 }],
      ['BE LONG orient=8', { le: false, tagType: 4, orientation: 8 }],
    ]) {
      const tiff = mkTiff(opts);
      const res = await heic.heicToPng(mkValidHeicWithTiff(tiff));
      const newOri = res.exifTiff ? readTiffOrientation(res.exifTiff) : -1;
      check(`heicToPng resetOrientation handles ${label}`, newOri === 1, `got ${newOri}`);
      check(`heicToPng PNG output has valid CRCs (${label})`, verifyPngCrcs(res.png).ok);
      check(`heicToPng PPM output has valid P6 header (${label})`, res.ppm.toString('ascii', 0, 11) === 'P6\n2 2\n255\n' && res.ppm.length === 11 + 12);
    }

    // Malformed TIFF (truncated IFD / bogus entry count / non-SHORT-LONG tag type) must not crash or corrupt
    const badTiffs = [
      ['huge IFD count', (() => { const b = Buffer.alloc(16); b.write('II', 0); b.writeUInt16LE(42, 2); b.writeUInt32LE(8, 4); b.writeUInt16LE(5000, 8); return b; })()],
      ['out-of-bounds IFD offset', (() => { const b = Buffer.alloc(16); b.write('II', 0); b.writeUInt16LE(42, 2); b.writeUInt32LE(99999, 4); return b; })()],
      ['ASCII tag type 2 (must not overwrite)', mkTiff({ le: true, tagType: 2, tagData: Buffer.from('6\0\0\0', 'latin1') })],
    ];
    for (const [label, tiff] of badTiffs) {
      const origCopy = Buffer.from(tiff);
      let ok = true;
      try {
        const res = await heic.heicToPng(mkValidHeicWithTiff(tiff));
        if (label.includes('ASCII') && res.exifTiff) {
          ok = res.exifTiff.equals(origCopy); // must leave non-SHORT/LONG untouched
        }
      } catch { ok = false; }
      check(`resetOrientation safely handles ${label}`, ok);
    }
  }

  // 7. exifSegment boundary: <= 65527 bytes returns Buffer, > 65527 returns null
  {
    const okSeg = heic.exifSegment(Buffer.alloc(65527));
    const tooBig = heic.exifSegment(Buffer.alloc(65528));
    check('exifSegment accepts max 65527B TIFF and returns null for 65528B', Buffer.isBuffer(okSeg) && tooBig === null);
  }

  // 8. encodePNG & encodePNGraw CRC + chunk checks
  {
    const rgba = Buffer.from([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 10, 20, 30, 255]);
    const pngAlpha = heic.encodePNG(2, 2, rgba, true, Buffer.from('ICC'), 1, false, { exifTiff: mkTiff({ orientation: 1 }), xmp: Buffer.from('<x/>') });
    const vAlpha = verifyPngCrcs(pngAlpha);
    check('encodePNG (RGBA + ICC + eXIf + XMP) has valid CRCs and chunks',
      vAlpha.ok && vAlpha.types.includes('iCCP') && vAlpha.types.includes('eXIf') && vAlpha.types.includes('iTXt'),
      JSON.stringify(vAlpha));

    const pngGray = heic.encodePNGraw(2, 2, 1, Buffer.from([10, 20, 30, 40]), null, 1, null);
    const vGray = verifyPngCrcs(pngGray);
    check('encodePNGraw (grayscale) has valid CRCs and colorType=0', vGray.ok && pngGray[25] === 0);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
