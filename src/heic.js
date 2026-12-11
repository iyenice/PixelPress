'use strict';
// HEIC/HEIF support: decode with libheif (WebAssembly) and pull the ICC profile and
// EXIF block straight out of the HEIF container, so colour (Display P3) and camera
// metadata survive conversion.
const zlib = require('zlib');

let libheif = null;
function lib() {
  if (!libheif) {
    const m = require('libheif-js/wasm-bundle');
    libheif = typeof m === 'function' ? m() : m;
  }
  return libheif;
}

// ---------------------------------------------------------------- ISOBMFF parsing
const VALID_ILOC_SIZES = new Set([0, 1, 2, 4, 8]);
const MAX_EXIF_BYTES = 16 * 1024 * 1024;

function boxes(buf, start, end) {
  const out = [];
  if (!buf || start < 0 || end > buf.length || start > end) return out;
  let i = start;
  while (i + 8 <= end) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    let hdr = 8;
    if (size === 1) {
      if (i + 16 > end) break;
      const big = buf.readBigUInt64BE(i + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) break;
      size = Number(big);
      hdr = 16;
    } else if (size === 0) {
      size = end - i;
    }
    if (type === 'uuid') hdr += 16;
    if (size < hdr || size > end - i) break;
    out.push({ type, start: i, body: i + hdr, end: i + size });
    i += size;
  }
  return out;
}
const child = (buf, box, type, skip = 0) => {
  if (!box || skip < 0 || box.body + skip > box.end) return undefined;
  return boxes(buf, box.body + skip, box.end).find((b) => b.type === type);
};

function readUIntN(buf, off, n, end = buf.length) {
  if (n === 0) return 0;
  if (off < 0 || n < 0 || off + n > end) return null;
  if (n === 1) return buf[off];
  if (n === 2) return buf.readUInt16BE(off);
  if (n === 4) return buf.readUInt32BE(off);
  if (n === 8) {
    const big = buf.readBigUInt64BE(off);
    return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : null;
  }
  return null;
}

/** Returns { icc: Buffer|null, exif: Buffer|null (TIFF header onward) } */
function heifMetadata(buf) {
  const res = { icc: null, exif: null };
  try {
    if (!buf) return res;
    if (!Buffer.isBuffer(buf)) {
      if (buf instanceof Uint8Array) buf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
      else return res;
    }
    const meta = boxes(buf, 0, buf.length).find((b) => b.type === 'meta');
    if (!meta || meta.end - meta.body < 4) return res;
    const M = { body: meta.body + 4, end: meta.end }; // full box
    const inner = boxes(buf, M.body, M.end);
    const get = (t) => inner.find((b) => b.type === t);

    // primary item
    let primary = null;
    const pitm = get('pitm');
    if (pitm && pitm.end - pitm.body >= 4) {
      const pv = buf[pitm.body];
      if (pv === 0 && pitm.body + 6 <= pitm.end) primary = buf.readUInt16BE(pitm.body + 4);
      else if (pv >= 1 && pitm.body + 8 <= pitm.end) primary = buf.readUInt32BE(pitm.body + 4);
    }

    // item types
    const items = {};
    const iinf = get('iinf');
    if (iinf && iinf.end - iinf.body >= 4) {
      const v = buf[iinf.body];
      const skip = 4 + (v === 0 ? 2 : 4);
      if (iinf.body + skip <= iinf.end) {
        for (const infe of boxes(buf, iinf.body + skip, iinf.end).filter((b) => b.type === 'infe')) {
          if (infe.end - infe.body < 4) continue;
          const iv = buf[infe.body];
          if (iv !== 2 && iv !== 3) continue;
          const idSize = iv === 2 ? 2 : 4;
          const typeOff = infe.body + 4 + idSize + 2;
          if (typeOff + 4 > infe.end) continue;
          const id = iv === 2 ? buf.readUInt16BE(infe.body + 4) : buf.readUInt32BE(infe.body + 4);
          items[id] = buf.toString('latin1', typeOff, typeOff + 4);
        }
      }
    }

    // item references (iref -> cdsc: content-describes links, e.g. Exif -> primary image)
    const primaryCdsc = [];
    const iref = get('iref');
    if (iref && iref.end - iref.body >= 4 && primary != null) {
      const rv = buf[iref.body];
      if (rv === 0 || rv === 1) {
        const idSize = rv === 0 ? 2 : 4;
        for (const rb of boxes(buf, iref.body + 4, iref.end)) {
          if (rb.type !== 'cdsc') continue;
          let p = rb.body;
          if (p + idSize + 2 > rb.end) continue;
          const fromId = idSize === 2 ? buf.readUInt16BE(p) : buf.readUInt32BE(p);
          p += idSize;
          const refCount = buf.readUInt16BE(p);
          p += 2;
          if (refCount > Math.floor((rb.end - p) / idSize)) continue;
          for (let j = 0; j < refCount; j++) {
            const toId = idSize === 2 ? buf.readUInt16BE(p) : buf.readUInt32BE(p);
            p += idSize;
            if (toId === primary) { primaryCdsc.push(fromId); break; }
          }
        }
      }
    }

    // item locations
    const loc = {};
    const iloc = get('iloc');
    if (iloc && iloc.end - iloc.body >= 6) {
      const v = buf[iloc.body];
      if (v <= 2) {
        let p = iloc.body + 4;
        const a = buf[p], b = buf[p + 1];
        const offSize = a >> 4, lenSize = a & 15, baseSize = b >> 4, idxSize = v >= 1 ? (b & 15) : 0;
        p += 2;
        const idSize = v < 2 ? 2 : 4;
        if (VALID_ILOC_SIZES.has(offSize) && VALID_ILOC_SIZES.has(lenSize) &&
            VALID_ILOC_SIZES.has(baseSize) && VALID_ILOC_SIZES.has(idxSize) &&
            p + idSize <= iloc.end) {
          const count = v < 2 ? buf.readUInt16BE(p) : buf.readUInt32BE(p);
          p += idSize;
          const itemHdrSize = idSize + (v >= 1 ? 2 : 0) + 2 + baseSize + 2;
          const extEntrySize = idxSize + offSize + lenSize;
          for (let k = 0; k < count; k++) {
            if (p + itemHdrSize > iloc.end) break;
            const id = v < 2 ? buf.readUInt16BE(p) : buf.readUInt32BE(p);
            p += idSize;
            let method = 0;
            if (v >= 1) { method = buf.readUInt16BE(p) & 15; p += 2; }
            const dref = buf.readUInt16BE(p); p += 2; // data_reference_index (0 = this file)
            const base = readUIntN(buf, p, baseSize, iloc.end); p += baseSize;
            if (base === null) break;
            const ec = buf.readUInt16BE(p); p += 2;
            if (extEntrySize > 0 ? ec > Math.floor((iloc.end - p) / extEntrySize) : ec > 1) break;
            const ext = [];
            let ok = true;
            for (let e = 0; e < ec; e++) {
              p += idxSize;
              const off = readUIntN(buf, p, offSize, iloc.end); p += offSize;
              const len = readUIntN(buf, p, lenSize, iloc.end); p += lenSize;
              if (off === null || len === null || base + off > Number.MAX_SAFE_INTEGER) { ok = false; break; }
              ext.push([base + off, len]);
            }
            if (!ok) break;
            loc[id] = { method, dref, ext };
          }
        }
      }
    }

    // EXIF item: prefer the Exif item linked to the primary image via iref `cdsc`, else first Exif item.
    // Payload format: 4-byte offset to TIFF header, then (optionally "Exif\0\0") TIFF data.
    try {
      const exifId = primaryCdsc.find((id) => items[id] === 'Exif' && loc[id])
        ?? Object.keys(items).find((id) => items[id] === 'Exif' && loc[id])
        ?? Object.keys(items).find((id) => items[id] === 'Exif');
      const idat = get('idat');
      const entry = exifId != null ? loc[exifId] : null;
      const m = entry && entry.dref === 0 ? entry.method : -1;
      if (entry && (m === 0 || (m === 1 && idat))) {
        const baseOff = m === 1 ? idat.body : 0;
        const maxEnd = m === 1 ? idat.end : buf.length;
        const parts = [];
        let totalLen = 0;
        let valid = true;
        for (const [o, l] of entry.ext) {
          const s = baseOff + o;
          if (o < 0 || l <= 0 || s < baseOff || s > maxEnd || l > maxEnd - s) continue;
          if (totalLen + l > MAX_EXIF_BYTES) { valid = false; break; }
          totalLen += l;
          parts.push(buf.subarray(s, s + l));
        }
        if (valid && parts.length) {
          const data = Buffer.concat(parts, totalLen);
          if (data.length >= 4) {
            const skip = data.readUInt32BE(0);
            if (skip <= data.length - 4) {
              const tiff = data.subarray(4 + skip);
              if (tiff.length > 8) {
                const ord = tiff.toString('latin1', 0, 2);
                const magic = ord === 'II' ? tiff.readUInt16LE(2) : ord === 'MM' ? tiff.readUInt16BE(2) : 0;
                if (magic === 42) res.exif = Buffer.from(tiff);
              }
            }
          }
        }
      }
    } catch { /* EXIF is best-effort; still extract ICC */ }

    // ICC: colr box of type 'prof' (or 'rICC') in ipco, associated with the primary item
    const iprp = get('iprp');
    if (iprp) {
      const ipco = child(buf, iprp, 'ipco');
      const props = ipco ? boxes(buf, ipco.body, ipco.end) : [];
      let assoc = null;
      for (const ipma of boxes(buf, iprp.body, iprp.end).filter((b) => b.type === 'ipma')) {
        if (primary == null || ipma.end - ipma.body < 8) continue;
        const v = buf[ipma.body], flags = buf.readUIntBE(ipma.body + 1, 3);
        let p = ipma.body + 4;
        const n = buf.readUInt32BE(p); p += 4;
        const idSize = v < 1 ? 2 : 4;
        const propSize = (flags & 1) ? 2 : 1;
        for (let k = 0; k < n; k++) {
          if (p + idSize + 1 > ipma.end) break;
          const id = v < 1 ? buf.readUInt16BE(p) : buf.readUInt32BE(p); p += idSize;
          const c = buf[p++];
          if (c > Math.floor((ipma.end - p) / propSize)) break;
          const list = [];
          for (let j = 0; j < c; j++) {
            let idx;
            if (flags & 1) { idx = buf.readUInt16BE(p) & 0x7fff; p += 2; } else { idx = buf[p] & 0x7f; p += 1; }
            if (idx > 0 && idx <= props.length) list.push(idx);
          }
          if (id === primary) assoc = assoc ? assoc.concat(list) : list;
        }
      }
      const first = assoc ? assoc.map((i) => props[i - 1]).filter(Boolean) : [];
      // Primary first; otherwise any colr in the container (grid tiles often carry it).
      for (const pbox of [...first, ...props]) {
        if (pbox.type !== 'colr' || pbox.end - pbox.body <= 4) continue;
        const ct = buf.toString('latin1', pbox.body, pbox.body + 4);
        if (ct === 'prof' || ct === 'rICC') { res.icc = Buffer.from(buf.subarray(pbox.body + 4, pbox.end)); break; }
      }
    }
  } catch { /* metadata is best-effort */ }
  return res;
}

/** Force EXIF Orientation to 1 (libheif already applied irot/imir to the pixels). */
function resetOrientation(tiff) {
  try {
    if (!Buffer.isBuffer(tiff) || tiff.length < 10) return tiff;
    const ord = tiff.toString('latin1', 0, 2);
    if (ord !== 'II' && ord !== 'MM') return tiff;
    const le = ord === 'II';
    const r16 = (o) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
    const r32 = (o) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
    const w16 = (o, v) => (le ? tiff.writeUInt16LE(v, o) : tiff.writeUInt16BE(v, o));
    const w32 = (o, v) => (le ? tiff.writeUInt32LE(v, o) : tiff.writeUInt32BE(v, o));
    if (r16(2) !== 42) return tiff;
    const ifd = r32(4);
    if (ifd < 8 || ifd + 2 > tiff.length) return tiff;
    const n = r16(ifd);
    const maxEntries = Math.floor((tiff.length - (ifd + 2)) / 12);
    const count = Math.min(n, maxEntries);
    for (let k = 0; k < count; k++) {
      const e = ifd + 2 + k * 12;
      if (r16(e) !== 0x0112) continue;
      const type = r16(e + 2);
      const cnt = r32(e + 4);
      if (cnt !== 1) continue;
      if (type === 3) w16(e + 8, 1);       // TIFF SHORT
      else if (type === 4) w32(e + 8, 1);  // TIFF LONG
    }
  } catch {}
  return tiff;
}

// ---------------------------------------------------------------- PNG writer
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function appendPngMeta(parts, meta) {
  if (!meta) return;
  if (meta.exifTiff && meta.exifTiff.length > 8) parts.push(chunk('eXIf', meta.exifTiff));
  if (meta.xmp && meta.xmp.length) parts.push(chunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0', 'latin1'), meta.xmp])));
}
function encodePNG(width, height, rgba, hasAlpha, icc, level = 1, gray = false, meta = null) {
  const ch = gray ? 1 : hasAlpha ? 4 : 3;
  const raw = Buffer.allocUnsafe((width * ch + 1) * height);
  for (let y = 0, o = 0; y < height; y++) {
    raw[o++] = 0;
    const row = y * width * 4;
    if (gray) for (let x = 0; x < width; x++) raw[o++] = rgba[row + x * 4];
    else if (hasAlpha) { raw.set(rgba.subarray(row, row + width * 4), o); o += width * 4; }
    else for (let x = 0; x < width; x++) { const p = row + x * 4; raw[o++] = rgba[p]; raw[o++] = rgba[p + 1]; raw[o++] = rgba[p + 2]; }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = gray ? 0 : hasAlpha ? 6 : 2;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (icc) parts.push(chunk('iCCP', Buffer.concat([Buffer.from('ICC Profile\0\0', 'latin1'), zlib.deflateSync(icc)])));
  appendPngMeta(parts, meta);
  parts.push(chunk('IDAT', zlib.deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/** Build a JPEG APP1 Exif segment from raw TIFF data. */
function exifSegment(tiff) {
  if (!tiff || !tiff.length) return null;
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  if (body.length + 2 > 0xffff) return null;
  const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([h, body]);
}

/** Decode the primary image of a HEIC/HEIF buffer to PNG (with ICC), plus metadata. */
async function heicDecode(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) throw new Error('HEIC: invalid input buffer');
  const L = lib();
  if (L.ready) await L.ready;
  const decoder = new L.HeifDecoder();
  const images = decoder.decode(buf);
  if (!images || !images.length) throw new Error('HEIC: no image found');
  const img = images[0];
  let width, height, rgba;
  try {
    width = img.get_width(); height = img.get_height();
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width * height > 200e6) {
      throw new Error('HEIC: invalid or unsupported image dimensions');
    }
    rgba = await new Promise((resolve, reject) => {
      const data = new Uint8ClampedArray(width * height * 4);
      img.display({ data, width, height }, (r) => (r && r.data ? resolve(r.data) : reject(new Error('HEIC decode failed'))));
    });
    if (rgba.length < width * height * 4) throw new Error('HEIC decode failed');
  } finally {
    for (const im of images) { try { if (im && typeof im.free === 'function') im.free(); } catch {} }
  }
  let hasAlpha = false;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) { hasAlpha = true; break; }
  const meta = heifMetadata(buf);
  const exifTiff = meta.exif ? resetOrientation(meta.exif) : null;
  return { rgba: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.length), width, height, hasAlpha, icc: meta.icc, exifTiff };
}

/** Decoded pixels + metadata -> the work files the encoders read (PNG, and a PPM for MozJPEG). */
function rasterToInput({ rgba, width, height, hasAlpha, icc, exifTiff, xmp }) {
  const exifSeg = exifTiff ? exifSegment(exifTiff) : null;
  const meta = exifTiff || xmp ? { exifTiff: exifTiff || null, xmp: xmp || null } : null;
  const png = encodePNG(width, height, rgba, hasAlpha, icc, 1, false, meta);
  const ppm = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) { ppm[j] = rgba[i]; ppm[j + 1] = rgba[i + 1]; ppm[j + 2] = rgba[i + 2]; }
  const ppmFile = Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`, 'ascii'), ppm]);
  return { png, ppm: ppmFile, width, height, hasAlpha, icc, exifSeg, exifTiff, xmp: xmp || null };
}

async function heicToPng(buf) {
  return rasterToInput(await heicDecode(buf));
}
/** PNG from packed 8-bit rows (c = 1 gray or 3 RGB) without touching single pixels. */
function encodePNGraw(width, height, c, data, icc, level = 1, meta = null) {
  const stride = width * c;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0, o = 0; y < height; y++, o += stride + 1) { raw[o] = 0; data.copy(raw, o + 1, y * stride, (y + 1) * stride); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = c === 1 ? 0 : 2;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (icc) parts.push(chunk('iCCP', Buffer.concat([Buffer.from('ICC Profile\0\0', 'latin1'), zlib.deflateSync(icc)])));
  appendPngMeta(parts, meta);
  parts.push(chunk('IDAT', zlib.deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}
module.exports = { heicToPng, heicDecode, rasterToInput, heifMetadata, resetOrientation, encodePNG, encodePNGraw, exifSegment };
