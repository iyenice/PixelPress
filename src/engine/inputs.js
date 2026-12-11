'use strict';
// Input-side features added in 1.2: WebP and TIFF decoding, resizing, and the metadata policy
// (keep all / remove location / remove all).

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { run, slotted } = require('./runtime');
const { segIs, jpegSegments, jpegEnd, iccSegments, orientPixels, ISO_GAINMAP } = require('./media');
const heic = require('../heic');

const WEBP_EXT = new Set(['.webp']);
const TIFF_EXT = new Set(['.tif', '.tiff']);

// ------------------------------------------------------------------------------------------ resize

const RESIZE_MODES = new Set(['long', 'width', 'height', 'percent', 'mp']);
/** Normalised resize request or null. Accepts { mode, value } or "long:2048". */
function resizeSpec(r) {
  if (!r) return null;
  if (typeof r === 'string') { const m = /^([a-z]+)[:=](\d+(?:\.\d+)?)$/i.exec(r.trim()); if (!m) return null; r = { mode: m[1].toLowerCase(), value: Number(m[2]) }; }
  const mode = String(r.mode || '').toLowerCase(), value = Number(r.value);
  if (!RESIZE_MODES.has(mode) || !Number.isFinite(value) || value <= 0) return null;
  if (mode === 'percent' && value >= 100) return null;
  return { mode, value };
}
/** Target size for an image of w x h (as displayed), or null when it is already small enough.
 *  Never enlarges. */
function resizeTarget(w, h, r) {
  const s = resizeSpec(r);
  if (!s || !(w > 0) || !(h > 0)) return null;
  let f = 1;
  if (s.mode === 'long') f = s.value / Math.max(w, h);
  else if (s.mode === 'width') f = s.value / w;
  else if (s.mode === 'height') f = s.value / h;
  else if (s.mode === 'percent') f = s.value / 100;
  else if (s.mode === 'mp') f = Math.sqrt((s.value * 1e6) / (w * h));
  if (!(f < 1)) return null;
  const nw = Math.max(1, Math.round(w * f)), nh = Math.max(1, Math.round(h * f));
  if (nw >= w && nh >= h) return null;
  return { w: nw, h: nh };
}

/** Lanczos-3 resampling of packed 8-bit pixels (c = 1, 3 or 4 channels; alpha is premultiplied
 *  while filtering). Self-contained: it is also run inside a worker thread from its source text. */
function resampleSync(src, w, h, c, nw, nh) {
  const A = 3;
  const weights = (inSize, outSize) => {
    const scale = inSize / outSize, fscale = Math.max(1, scale), support = A * fscale;
    const lo = new Int32Array(outSize), len = new Int32Array(outSize), all = [];
    for (let i = 0; i < outSize; i++) {
      const center = (i + 0.5) * scale;
      const a = Math.max(0, Math.floor(center - support)), b = Math.min(inSize - 1, Math.ceil(center + support));
      const wts = new Float32Array(b - a + 1); let sum = 0;
      for (let k = a; k <= b; k++) {
        const x = (k + 0.5 - center) / fscale, ax = Math.abs(x);
        let v = 0;
        if (ax < 1e-7) v = 1; else if (ax < A) { const px = Math.PI * x; v = (A * Math.sin(px) * Math.sin(px / A)) / (px * px); }
        wts[k - a] = v; sum += v;
      }
      if (sum === 0) { wts.fill(1 / wts.length); } else for (let k = 0; k < wts.length; k++) wts[k] /= sum;
      lo[i] = a; len[i] = wts.length; all.push(wts);
    }
    return { lo, len, all };
  };
  const FIX = 32; // intermediate keeps 5 fractional bits (Lanczos overshoot stays inside Int16)
  const wx = weights(w, nw), wy = weights(h, nh);
  const mid = new Int16Array(h * nw * c);
  const clamp16 = (v) => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);
  for (let y = 0; y < h; y++) {
    const row = y * w * c, orow = y * nw * c;
    for (let x = 0; x < nw; x++) {
      const a = wx.lo[x], wts = wx.all[x], n = wx.len[x];
      if (c === 4) {
        let r = 0, g = 0, b = 0, al = 0;
        for (let k = 0; k < n; k++) { const p = row + (a + k) * 4, wa = wts[k] * src[p + 3]; r += wa * src[p]; g += wa * src[p + 1]; b += wa * src[p + 2]; al += wa; }
        const o = orow + x * 4; // premultiplied colour, scaled to 0..255
        mid[o] = clamp16(Math.round((r / 255) * FIX)); mid[o + 1] = clamp16(Math.round((g / 255) * FIX)); mid[o + 2] = clamp16(Math.round((b / 255) * FIX)); mid[o + 3] = clamp16(Math.round(al * FIX));
      } else {
        for (let ch = 0; ch < c; ch++) {
          let s = 0;
          for (let k = 0; k < n; k++) s += wts[k] * src[row + (a + k) * c + ch];
          mid[orow + x * c + ch] = clamp16(Math.round(s * FIX));
        }
      }
    }
  }
  const out = new Uint8Array(nw * nh * c);
  const px = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
  const acc = new Float32Array(nw * c);
  for (let y = 0; y < nh; y++) {
    const a = wy.lo[y], wts = wy.all[y], n = wy.len[y];
    acc.fill(0);
    for (let k = 0; k < n; k++) {
      const wk = wts[k], row = (a + k) * nw * c;
      for (let i = 0; i < nw * c; i++) acc[i] += wk * mid[row + i];
    }
    const orow = y * nw * c;
    if (c === 4) {
      for (let x = 0; x < nw; x++) {
        const i = x * 4, al = acc[i + 3] / FIX;
        if (al <= 0.5) { out[orow + i] = out[orow + i + 1] = out[orow + i + 2] = out[orow + i + 3] = 0; continue; }
        const k = 255 / (al * FIX);
        out[orow + i] = px(acc[i] * k); out[orow + i + 1] = px(acc[i + 1] * k); out[orow + i + 2] = px(acc[i + 2] * k); out[orow + i + 3] = px(al);
      }
    } else for (let i = 0; i < nw * c; i++) out[orow + i] = px(acc[i] / FIX);
  }
  return out;
}

let workerOk = true;
/** Resample off the main thread (so the window stays responsive and photos run in parallel);
 *  falls back to the same code on the main thread if worker threads are unavailable. */
async function resample(data, w, h, c, nw, nh) {
  const n = w * h * c;
  if (!Number.isInteger(nw) || !Number.isInteger(nh) || nw < 1 || nh < 1 || data.length < n) throw new Error('resize: invalid image size');
  return slotted(1, async () => {
    if (workerOk) {
      try {
        const { Worker } = require('worker_threads');
        const copy = new Uint8Array(n); copy.set(data.subarray(0, n));
        const code = `const { parentPort, workerData } = require('worker_threads');
const resampleSync = ${resampleSync.toString()};
const d = workerData; const out = resampleSync(new Uint8Array(d.buf), d.w, d.h, d.c, d.nw, d.nh);
parentPort.postMessage(out.buffer, [out.buffer]);`;
        const buf = await new Promise((res, rej) => {
          const wk = new Worker(code, { eval: true, workerData: { buf: copy.buffer, w, h, c, nw, nh }, transferList: [copy.buffer] });
          wk.once('message', res); wk.once('error', rej);
          wk.once('exit', (codeN) => { if (codeN !== 0) rej(new Error('resize worker stopped')); });
        });
        return Buffer.from(buf);
      } catch (e) {
        if (!/invalid image size/.test(String(e && e.message))) workerOk = false; // no worker threads here: use the main thread from now on
      }
    }
    return Buffer.from(resampleSync(data, w, h, c, nw, nh).buffer);
  });
}

// ---------------------------------------------------------------------------------- EXIF helpers

function tiffIO(b, t) {
  const ord = b.toString('latin1', t, t + 2);
  if (ord !== 'II' && ord !== 'MM') return null;
  const le = ord === 'II';
  return {
    le,
    r16: (p) => (le ? b.readUInt16LE(p) : b.readUInt16BE(p)), r32: (p) => (le ? b.readUInt32LE(p) : b.readUInt32BE(p)),
    w16: (p, v) => (le ? b.writeUInt16LE(v, p) : b.writeUInt16BE(v, p)), w32: (p, v) => (le ? b.writeUInt32LE(v, p) : b.writeUInt32BE(v, p)),
  };
}
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

/** Remove the GPS block from raw EXIF (TIFF) data in place: its values are zeroed and its entry is
 *  taken out of the main directory. Nothing else moves, so maker notes and thumbnails stay valid.
 *  Returns { tiff, changed }. */
function stripGpsTiff(tiffIn) {
  if (!tiffIn || tiffIn.length < 14) return { tiff: tiffIn, changed: false };
  const b = Buffer.from(tiffIn), io = tiffIO(b, 0);
  if (!io) return { tiff: tiffIn, changed: false };
  try {
    const ifd0 = io.r32(4);
    if (ifd0 + 2 > b.length) return { tiff: tiffIn, changed: false };
    const n = io.r16(ifd0);
    if (ifd0 + 2 + n * 12 + 4 > b.length) return { tiff: tiffIn, changed: false };
    let at = -1;
    for (let k = 0; k < n; k++) if (io.r16(ifd0 + 2 + k * 12) === 0x8825) { at = k; break; }
    if (at < 0) return { tiff: tiffIn, changed: false };
    const e = ifd0 + 2 + at * 12, gps = io.r32(e + 8);
    if (gps > 0 && gps + 2 <= b.length) {
      const gn = io.r16(gps), gEnd = gps + 2 + gn * 12 + 4;
      if (gEnd <= b.length) {
        for (let k = 0; k < gn; k++) {
          const ge = gps + 2 + k * 12, type = io.r16(ge + 2), count = io.r32(ge + 4);
          const size = (TYPE_SIZE[type] || 1) * count;
          if (size > 4) { const off = io.r32(ge + 8); if (off > 0 && off + size <= b.length) b.fill(0, off, off + size); }
        }
        b.fill(0, gps, gEnd);
      }
    }
    // close the gap in the main directory: later entries and the next-directory pointer move up
    const tail = ifd0 + 2 + n * 12 + 4;
    b.copy(b, e, e + 12, tail);
    b.fill(0, tail - 12, tail);
    io.w16(ifd0, n - 1);
    return { tiff: b, changed: true };
  } catch { return { tiff: tiffIn, changed: false }; }
}

/** Panasonic / Leica compact cameras with GPS write the place (country, state, city, landmark)
 *  as text into their maker note. Blank those values in place. Returns { tiff, changed }. */
const PANASONIC_PLACE = new Set([0x0069, 0x006b, 0x006d, 0x006f, 0x0088]);
function scrubMakerPlaces(tiffIn) {
  if (!tiffIn || tiffIn.length < 14) return { tiff: tiffIn, changed: false };
  const b = Buffer.from(tiffIn), io = tiffIO(b, 0);
  if (!io) return { tiff: tiffIn, changed: false };
  try {
    const find = (ifd, tag) => { if (!ifd || ifd + 2 > b.length) return -1; const n = io.r16(ifd); for (let k = 0; k < n; k++) { const e = ifd + 2 + k * 12; if (e + 12 > b.length) break; if (io.r16(e) === tag) return e; } return -1; };
    const ex = find(io.r32(4), 0x8769); if (ex < 0) return { tiff: tiffIn, changed: false };
    const mn = find(io.r32(ex + 8), 0x927c); if (mn < 0) return { tiff: tiffIn, changed: false };
    const len = io.r32(mn + 4), at = io.r32(mn + 8);
    if (len < 16 || at + len > b.length || b.toString('latin1', at, at + 9) !== 'Panasonic') return { tiff: tiffIn, changed: false };
    const dir = at + 12, n = io.r16(dir);
    let changed = false;
    for (let k = 0; k < n; k++) {
      const e = dir + 2 + k * 12; if (e + 12 > at + len) break;
      if (!PANASONIC_PLACE.has(io.r16(e))) continue;
      const size = (TYPE_SIZE[io.r16(e + 2)] || 1) * io.r32(e + 4);
      const p = size <= 4 ? e + 8 : io.r32(e + 8);
      if (size > 0 && p + size <= b.length) { for (let i = p; i < p + size; i++) if (b[i] !== 0) { changed = true; break; } b.fill(0, p, p + size); }
    }
    return changed ? { tiff: b, changed: true } : { tiff: tiffIn, changed: false };
  } catch { return { tiff: tiffIn, changed: false }; }
}

/** Blank GPS properties in an XMP packet (same length, padded with spaces). */
function stripGpsXmp(xmpIn) {
  if (!xmpIn || !xmpIn.length) return { xmp: xmpIn, changed: false };
  const s = xmpIn.toString('latin1');
  if (!/GPS|photoshop:(City|State|Country)|Iptc4xmp(Core|Ext):(Location|CountryCode)/.test(s)) return { xmp: xmpIn, changed: false };
  const blank = (m) => ' '.repeat(m.length);
  const PLACE = '(?:photoshop:(?:City|State|Country)|Iptc4xmpCore:(?:Location|CountryCode)|Iptc4xmpExt:(?:LocationShown|LocationCreated))';
  const out = s
    .replace(new RegExp(`<(${PLACE})(\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`, 'g'), blank)
    .replace(new RegExp(`<${PLACE}(\\s[^>]*)?\\/>`, 'g'), blank)
    .replace(new RegExp(`${PLACE}\\s*=\\s*"[^"]*"`, 'g'), blank)
    .replace(new RegExp(`${PLACE}\\s*=\\s*'[^']*'`, 'g'), blank)
    .replace(/<([A-Za-z0-9_]+:GPS[A-Za-z0-9_]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g, blank)
    .replace(/<[A-Za-z0-9_]+:GPS[A-Za-z0-9_]*(\s[^>]*)?\/>/g, blank)
    .replace(/[A-Za-z0-9_]+:GPS[A-Za-z0-9_]*\s*=\s*"[^"]*"/g, blank)
    .replace(/[A-Za-z0-9_]+:GPS[A-Za-z0-9_]*\s*=\s*'[^']*'/g, blank);
  return out === s ? { xmp: xmpIn, changed: false } : { xmp: Buffer.from(out, 'latin1'), changed: true };
}

/** Remove place names (city, sub-location, state, country) from an IPTC block (the body of a
 *  Photoshop APP13 segment, after its "Photoshop 3.0\\0" signature). Returns { body, changed }. */
const IPTC_PLACE = new Set([26, 27, 90, 92, 95, 100, 101]);
function stripIptcPlaces(bodyIn) {
  try {
    const parts = []; let i = 0, changed = false;
    while (i + 12 <= bodyIn.length) {
      if (bodyIn.toString('latin1', i, i + 4) !== '8BIM') return { body: bodyIn, changed: false };
      const id = bodyIn.readUInt16BE(i + 4);
      let p = i + 6; const nameLen = bodyIn[p]; p += 1 + nameLen; if ((1 + nameLen) & 1) p++;
      if (p + 4 > bodyIn.length) return { body: bodyIn, changed: false };
      const size = bodyIn.readUInt32BE(p); p += 4;
      if (p + size > bodyIn.length) return { body: bodyIn, changed: false };
      let data = bodyIn.subarray(p, p + size);
      if (id === 0x0404) {
        const keep = []; let q = 0, ok = true, cut = false;
        while (q + 5 <= data.length) {
          if (data[q] !== 0x1c) { ok = false; break; }
          const rec = data[q + 1], ds = data[q + 2], len = data.readUInt16BE(q + 3);
          if (len & 0x8000 || q + 5 + len > data.length) { ok = false; break; }
          if (rec === 2 && IPTC_PLACE.has(ds)) cut = true; else keep.push(data.subarray(q, q + 5 + len));
          q += 5 + len;
        }
        if (ok && cut) { data = Buffer.concat(keep); changed = true; }
      }
      const head = Buffer.from(bodyIn.subarray(i, p)); head.writeUInt32BE(data.length, head.length - 4);
      parts.push(head, data); if (data.length & 1) parts.push(Buffer.from([0]));
      i = p + size + (size & 1);
    }
    return changed ? { body: Buffer.concat(parts), changed: true } : { body: bodyIn, changed: false };
  } catch { return { body: bodyIn, changed: false }; }
}

/** Smallest valid EXIF block that carries only an orientation (used when all metadata is removed
 *  from a photo that is not stored upright). */
function minimalExifTiff(o) {
  const b = Buffer.alloc(26);
  b.write('II', 0, 'latin1'); b.writeUInt16LE(42, 2); b.writeUInt32LE(8, 4);
  b.writeUInt16LE(1, 8); b.writeUInt16LE(0x0112, 10); b.writeUInt16LE(3, 12); b.writeUInt32LE(1, 14); b.writeUInt16LE(o, 18);
  b.writeUInt32LE(0, 22);
  return b;
}

/** Update PixelXDimension / PixelYDimension in raw EXIF after a resize (in place on a copy). */
function exifSetDimsTiff(tiffIn, w, h) {
  if (!tiffIn || tiffIn.length < 14) return tiffIn;
  const b = Buffer.from(tiffIn), io = tiffIO(b, 0);
  if (!io) return tiffIn;
  try {
    const walk = (ifd, cb) => { if (ifd + 2 > b.length) return; const n = io.r16(ifd); for (let k = 0; k < n; k++) { const e = ifd + 2 + k * 12; if (e + 12 > b.length) break; cb(e); } };
    let sub = 0;
    walk(io.r32(4), (e) => { if (io.r16(e) === 0x8769) sub = io.r32(e + 8); });
    if (sub) walk(sub, (e) => {
      const tag = io.r16(e), put = (v) => (io.r16(e + 2) === 3 ? io.w16(e + 8, Math.min(65535, v)) : io.w32(e + 8, v));
      if (tag === 0xa002) put(w); if (tag === 0xa003) put(h);
    });
    return b;
  } catch { return tiffIn; }
}

const isExif = (s) => segIs(s, 0xe1, 'Exif\0');
const isXmp = (s) => segIs(s, 0xe1, 'http://ns.adobe.com/xap/1.0/\0');
const isIcc = (s) => segIs(s, 0xe2, 'ICC_PROFILE');
const XMP_SIG = 'http://ns.adobe.com/xap/1.0/\0';
function app1(sig, body) {
  const payload = Buffer.concat([Buffer.from(sig, 'latin1'), body]);
  if (payload.length + 2 > 0xffff) return null;
  const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(payload.length + 2, 2);
  return { marker: 0xe1, buf: Buffer.concat([h, payload]) };
}
const exifSegOf = (tiff) => app1('Exif\0\0', tiff);
const xmpSegOf = (xmp) => app1(XMP_SIG, xmp);

function metaPolicy(opts) {
  const p = opts && opts.metadata;
  return p === 'no-location' || p === 'none' ? p : 'all';
}

/** Apply the metadata policy to a list of JPEG-style metadata segments.
 *  Returns { segs, changed } - changed is true when something was actually removed. */
function applyMetaPolicy(segsIn, policy) {
  const segs = segsIn || [];
  if (policy === 'none') {
    const keep = segs.filter(isIcc);
    return { segs: keep, changed: keep.length !== segs.length };
  }
  if (policy === 'no-location') {
    let changed = false;
    const out = segs.map((s) => {
      if (isExif(s)) { const r = stripGpsTiff(s.buf.subarray(10)), r2 = scrubMakerPlaces(r.tiff); if (r.changed || r2.changed) { changed = true; return exifSegOf(r2.tiff) || s; } }
      else if (isXmp(s)) { const r = stripGpsXmp(s.buf.subarray(4 + XMP_SIG.length)); if (r.changed) { changed = true; return xmpSegOf(r.xmp) || s; } }
      else if (segIs(s, 0xed, 'Photoshop 3.0')) {
        const r = stripIptcPlaces(s.buf.subarray(18));
        if (r.changed) {
          const payload = Buffer.concat([s.buf.subarray(4, 18), r.body]);
          if (payload.length + 2 <= 0xffff) { const h = Buffer.from([0xff, 0xed, 0, 0]); h.writeUInt16BE(payload.length + 2, 2); changed = true; return { marker: 0xed, buf: Buffer.concat([h, payload]) }; }
        }
      }
      return s;
    });
    return { segs: out, changed };
  }
  return { segs, changed: false };
}
function exifSetDims(segs, w, h) {
  return (segs || []).map((s) => (isExif(s) ? (exifSegOf(exifSetDimsTiff(s.buf.subarray(10), w, h)) || s) : s));
}

/** JPEG work copy with its metadata replaced by `segs` and everything after the main image
 *  (gain map, trailer) cut off. Pixel data is untouched. */
function rewriteJpegMeta(buf, segs) {
  const end = jpegEnd(buf);
  const main = end > 0 ? buf.subarray(0, end) : buf;
  const j = jpegSegments(main);
  if (!j) return buf;
  const keep = j.segs.filter((s) => !(s.marker === 0xe1 || s.marker === 0xed || segIs(s, 0xe2, 'MPF\0') || segIs(s, 0xe2, ISO_GAINMAP)
    || (s.marker === 0xe0 && (segs || []).some(isExif))));
  const add = (segs || []).filter((s) => !isIcc(s));
  const app0 = keep.filter((s) => s.marker === 0xe0), rest = keep.filter((s) => s.marker !== 0xe0);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...app0.map((s) => s.buf), ...add.map((s) => s.buf), ...rest.map((s) => s.buf), j.rest]);
}

// -------------------------------------------------------------------------------------- WebP in

function riffChunks(buf) {
  const out = {};
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') return null;
  let i = 12;
  while (i + 8 <= buf.length) {
    const id = buf.toString('latin1', i, i + 4), size = buf.readUInt32LE(i + 4);
    if (i + 8 + size > buf.length) { if (!out[id]) out[id] = buf.subarray(i + 8); break; }
    if (!out[id]) out[id] = buf.subarray(i + 8, i + 8 + size);
    i += 8 + size + (size & 1);
  }
  return out;
}
function webpDims(buf) {
  try {
    const c = riffChunks(buf); if (!c) return null;
    if (c.VP8X && c.VP8X.length >= 10) return { w: 1 + c.VP8X.readUIntLE(4, 3), h: 1 + c.VP8X.readUIntLE(7, 3) };
    if (c['VP8 '] && c['VP8 '].length >= 10) return { w: c['VP8 '].readUInt16LE(6) & 0x3fff, h: c['VP8 '].readUInt16LE(8) & 0x3fff };
    if (c.VP8L && c.VP8L.length >= 5) { const v = c.VP8L.readUInt32LE(1); return { w: 1 + (v & 0x3fff), h: 1 + ((v >> 14) & 0x3fff) }; }
  } catch {}
  return null;
}
function readPam(buf) {
  const end = buf.indexOf('ENDHDR\n');
  if (buf.toString('latin1', 0, 2) !== 'P7' || end < 0) throw new Error('unexpected decoder output');
  const hdr = buf.toString('latin1', 0, end);
  const num = (k) => { const m = new RegExp(`\\b${k}\\s+(\\d+)`).exec(hdr); return m ? Number(m[1]) : 0; };
  const w = num('WIDTH'), h = num('HEIGHT'), d = num('DEPTH');
  if (!w || !h || d !== 4 || num('MAXVAL') !== 255) throw new Error('unexpected decoder output');
  const data = buf.subarray(end + 7);
  if (data.length < w * h * 4) throw new Error('decoder output is incomplete');
  return { w, h, data: data.subarray(0, w * h * 4) };
}
function exifOrientation(tiff) {
  try {
    const io = tiffIO(tiff, 0); if (!io) return 1;
    const ifd = io.r32(4), n = io.r16(ifd);
    for (let k = 0; k < n; k++) { const e = ifd + 2 + k * 12; if (e + 12 > tiff.length) break; if (io.r16(e) === 0x0112) { const v = io.r16(e + 8); return v >= 1 && v <= 8 ? v : 1; } }
  } catch {}
  return 1;
}
function orientRgba(r, o) {
  if (!(o > 1 && o <= 8)) return r;
  const up = orientPixels({ w: r.width, h: r.height, c: 4, data: r.rgba }, o);
  return { ...r, rgba: up.data, width: up.w, height: up.h };
}

async function decodeWebp(head, tmp) {
  const c = riffChunks(head);
  if (!c) throw new Error('Not a valid WebP file');
  if (c.ANIM || c.ANMF) throw new Error('Animated WebP is not supported - original left untouched');
  await fsp.writeFile(path.join(tmp, 'src.webp'), head);
  const r = await slotted(1, () => run('dwebp', ['src.webp', '-pam', '-o', 'src.pam'], tmp));
  if (r.code !== 0 || !fs.existsSync(path.join(tmp, 'src.pam'))) throw new Error('WebP could not be decoded (damaged file?) - original left untouched');
  const pam = readPam(await fsp.readFile(path.join(tmp, 'src.pam')));
  await fsp.rm(path.join(tmp, 'src.pam'), { force: true }); await fsp.rm(path.join(tmp, 'src.webp'), { force: true });
  let hasAlpha = false;
  for (let i = 3; i < pam.data.length; i += 4) if (pam.data[i] !== 255) { hasAlpha = true; break; }
  let exifTiff = c.EXIF && c.EXIF.length > 8 ? Buffer.from(c.EXIF) : null;
  if (exifTiff && exifTiff.toString('latin1', 0, 6) === 'Exif\0\0') exifTiff = exifTiff.subarray(6);
  if (exifTiff && !tiffIO(exifTiff, 0)) exifTiff = null;
  let out = { rgba: Buffer.from(pam.data), width: pam.w, height: pam.h, hasAlpha, icc: c.ICCP && c.ICCP.length ? Buffer.from(c.ICCP) : null, exifTiff, xmp: c['XMP '] && c['XMP '].length ? Buffer.from(c['XMP ']) : null };
  if (exifTiff) { const o = exifOrientation(exifTiff); if (o > 1) { out = orientRgba(out, o); out.exifTiff = heic.resetOrientation(exifTiff); } }
  return out;
}

// -------------------------------------------------------------------------------------- TIFF in

const IFD0_KEEP = new Set([270, 271, 272, 282, 283, 296, 305, 306, 315, 33432]);
/** Camera data of a TIFF as a stand-alone EXIF block: selected main tags, the whole Exif
 *  directory and the GPS directory, copied value for value (same byte order). */
function tiffToExif(buf) {
  try {
    const io = tiffIO(buf, 0); if (!io || io.r16(2) !== 42) return null;
    const readIfd = (off, filter) => {
      const list = [];
      if (!off || off + 2 > buf.length) return list;
      const n = io.r16(off);
      for (let k = 0; k < n; k++) {
        const e = off + 2 + k * 12; if (e + 12 > buf.length) break;
        const tag = io.r16(e), type = io.r16(e + 2), count = io.r32(e + 4), size = (TYPE_SIZE[type] || 0) * count;
        if (!size || size > 1 << 20 || (filter && !filter(tag))) continue;
        let val;
        if (size <= 4) val = Buffer.from(buf.subarray(e + 8, e + 12));
        else { const p = io.r32(e + 8); if (p + size > buf.length) continue; val = Buffer.from(buf.subarray(p, p + size)); }
        list.push({ tag, type, count, size, val });
      }
      return list;
    };
    const ifd0 = io.r32(4);
    let exifOff = 0, gpsOff = 0;
    { const n = io.r16(ifd0); for (let k = 0; k < n; k++) { const e = ifd0 + 2 + k * 12; if (e + 12 > buf.length) break; const tag = io.r16(e); if (tag === 0x8769) exifOff = io.r32(e + 8); if (tag === 0x8825) gpsOff = io.r32(e + 8); } }
    const main = readIfd(ifd0, (t) => IFD0_KEEP.has(t));
    const exif = readIfd(exifOff, (t) => t !== 0xa005); // no interoperability pointer
    const gps = readIfd(gpsOff, null);
    if (!main.length && !exif.length && !gps.length) return null;
    const dirSize = (l) => 2 + l.length * 12 + 4, dataSize = (l) => l.reduce((a, x) => a + (x.size > 4 ? x.size + (x.size & 1) : 0), 0);
    const nMain = main.length + (exif.length ? 1 : 0) + (gps.length ? 1 : 0);
    const mainOff = 8, mainDir = 2 + nMain * 12 + 4, mainData = mainOff + mainDir;
    const exifAt = mainData + dataSize(main), exifData = exifAt + dirSize(exif);
    const gpsAt = exif.length ? exifData + dataSize(exif) : exifAt, gpsData = gpsAt + dirSize(gps);
    const total = (gps.length ? gpsData + dataSize(gps) : gpsAt);
    const out = Buffer.alloc(total);
    const w16 = (p, v) => (io.le ? out.writeUInt16LE(v, p) : out.writeUInt16BE(v, p)), w32 = (p, v) => (io.le ? out.writeUInt32LE(v, p) : out.writeUInt32BE(v, p));
    out.write(io.le ? 'II' : 'MM', 0, 'latin1'); w16(2, 42); w32(4, mainOff);
    const writeDir = (at, list, dataAt, extra) => {
      const entries = [...list.map((x) => ({ ...x })), ...extra].sort((a, b) => a.tag - b.tag);
      w16(at, entries.length);
      let d = dataAt;
      entries.forEach((x, k) => {
        const e = at + 2 + k * 12;
        w16(e, x.tag); w16(e + 2, x.type); w32(e + 4, x.count);
        if (x.ptr != null) w32(e + 8, x.ptr);
        else if (x.size <= 4) x.val.copy(out, e + 8);
        else { w32(e + 8, d); x.val.copy(out, d); d += x.size + (x.size & 1); }
      });
      w32(at + 2 + entries.length * 12, 0);
    };
    writeDir(mainOff, main, mainData, [...(exif.length ? [{ tag: 0x8769, type: 4, count: 1, ptr: exifAt }] : []), ...(gps.length ? [{ tag: 0x8825, type: 4, count: 1, ptr: gpsAt }] : [])]);
    if (exif.length) writeDir(exifAt, exif, exifData, []);
    if (gps.length) writeDir(gpsAt, gps, gpsData, []);
    return out.length + 8 <= 0xffff ? out : null;
  } catch { return null; }
}
function tiffDims(buf) {
  try {
    const io = tiffIO(buf, 0); if (!io || io.r16(2) !== 42) return null;
    const ifd = io.r32(4), n = io.r16(ifd); let w = 0, h = 0;
    for (let k = 0; k < n; k++) { const e = ifd + 2 + k * 12; if (e + 12 > buf.length) break; const tag = io.r16(e), v = io.r16(e + 2) === 3 ? io.r16(e + 8) : io.r32(e + 8); if (tag === 256) w = v; if (tag === 257) h = v; }
    return w && h ? { w, h } : null;
  } catch { return null; }
}

async function decodeTiff(head) {
  let UTIF;
  try { UTIF = require('utif2'); } catch { throw new Error('TIFF support is not installed'); }
  let ifds;
  try { ifds = UTIF.decode(head); } catch { throw new Error('TIFF could not be read (damaged file?) - original left untouched'); }
  // the full-size picture: the largest directory that holds pixels (others are previews / pages)
  const pages = (ifds || []).filter((d) => d && d.t256 && d.t257);
  if (!pages.length) throw new Error('TIFF holds no picture - original left untouched');
  const ifd = pages.reduce((a, d) => (d.t256[0] * d.t257[0] > a.t256[0] * a.t257[0] ? d : a));
  const photometric = ifd.t262 ? ifd.t262[0] : 1, bits = ifd.t258 ? ifd.t258[0] : 1, fmt = ifd.t339 ? ifd.t339[0] : 1;
  if (![0, 1, 2, 3].includes(photometric)) throw new Error('TIFF colour mode not supported (CMYK, Lab or YCbCr) - original left untouched');
  if (fmt === 3 || bits > 16) throw new Error('TIFF with floating-point or 32-bit samples is not supported - original left untouched');
  const width = ifd.t256[0], height = ifd.t257[0];
  if (!(width > 0 && height > 0) || width * height > 400e6) throw new Error('TIFF: invalid or unsupported image dimensions');
  // every strip / tile must lie inside the file: a cut-off TIFF would otherwise decode to a partly empty picture
  const offs = ifd.t273 || ifd.t324 || [], lens = ifd.t279 || ifd.t325 || [];
  if (!offs.length || offs.length !== lens.length || offs.some((o, k) => !(o > 0) || o + lens[k] > head.length)) {
    throw new Error('TIFF is cut off or damaged - original left untouched');
  }
  let rgba;
  try { UTIF.decodeImage(head, ifd, ifds); rgba = UTIF.toRGBA8(ifd); } catch { throw new Error('TIFF compression not supported or data damaged - original left untouched'); }
  if (!rgba || rgba.length < width * height * 4) throw new Error('TIFF could not be decoded - original left untouched');
  const data = Buffer.from(rgba.buffer, rgba.byteOffset, width * height * 4);
  let hasAlpha = false;
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) { hasAlpha = true; break; }
  const bytes = (v) => (v && v.length ? Buffer.from(v) : null);
  const first = ifds[0] || ifd;
  let out = { rgba: data, width, height, hasAlpha, icc: bytes(ifd.t34675 || first.t34675), exifTiff: tiffToExif(head), xmp: bytes(ifd.t700 || first.t700), pages: pages.length };
  const o = ifd.t274 ? ifd.t274[0] : 1;
  if (o > 1 && o <= 8) out = orientRgba(out, o);
  return out;
}

/** Size of a WebP or TIFF from its header (for the memory estimate). */
function foreignDims(head) {
  if (!head || head.length < 16) return null;
  if (head.toString('latin1', 0, 4) === 'RIFF') return webpDims(head);
  return tiffDims(head);
}

module.exports = {
  WEBP_EXT, TIFF_EXT,
  resizeSpec, resizeTarget, resampleSync, resample,
  metaPolicy, applyMetaPolicy, stripGpsTiff, stripGpsXmp, stripIptcPlaces, scrubMakerPlaces, minimalExifTiff, exifSetDims, exifSetDimsTiff, exifSegOf, xmpSegOf, rewriteJpegMeta,
  riffChunks, webpDims, decodeWebp, tiffToExif, tiffDims, decodeTiff, foreignDims, exifOrientation,
};
