'use strict';
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const zlib = require('zlib');
const { APP_VERSION, run, slotted } = require('./runtime');

const INPUT_EXT = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.heic', '.heif', '.webp', '.tif', '.tiff']);
const HEIC_EXT = new Set(['.heic', '.heif']);
const ISO_GAINMAP = 'urn:iso:std:iso:ts:21496:-1\0'; // ISO HDR gain-map marker (iPhone 17, Android)

const isSof = (m) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

function sniff(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8) {
    if (b[2] === 0xff) return 'jpeg';
    const k = b.indexOf(0xff, 2);
    if (k > 2 && k < 64 && k + 1 < b.length) {
      const m = b[k + 1];
      if (m === 0xff || m === 0xdb || m === 0xdd || m === 0xfe || (m >= 0xe0 && m <= 0xef) || (m >= 0xc0 && m <= 0xc2)) return 'jpeg';
    }
  }
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47) return 'png';
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(b.toString('latin1', 8, 12))) return 'heic';
  if (b.length >= 16 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (b.length >= 16 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 42 && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 42))) return 'tiff';
  return null;
}

/** Walk JPEG header segments from SOI up to SOS/EOI, tolerating 0xFF fill bytes,
 *  standalone markers (0x00, 0x01, 0xD0..0xD7, 0xD8), and extraneous padding bytes
 *  between markers. Calls onSeg(marker, offset, len) where offset points to the 0xFF
 *  marker byte and len >= 2 is fully within buf. Return a non-undefined value to stop early. */
function walkJpegHeader(buf, onSeg, onSos) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 1 < buf.length) {
    if (buf[i] !== 0xff) {
      const n = buf.indexOf(0xff, i);
      if (n < 0) break;
      i = n;
    }
    while (i + 1 < buf.length && buf[i + 1] === 0xff) i++;
    if (i + 1 >= buf.length) break;
    const m = buf[i + 1];
    if (m === 0xd9) break;
    if (m === 0x00 || m === 0x01 || m === 0xd8 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    if (m === 0xda) return onSos && i + 4 <= buf.length ? onSos(i) : undefined;
    if (i + 4 > buf.length) break;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) break;
    const r = onSeg(m, i, len);
    if (r !== undefined) return r;
    i += 2 + len;
  }
  return undefined;
}

/** EXIF orientation of a JPEG (1 = normal). */
function jpegOrientation(buf) {
  return walkJpegHeader(buf, (marker, i, len) => {
    if (marker !== 0xe1 || len < 16 || buf.toString('latin1', i + 4, i + 9) !== 'Exif\0') return undefined;
    const t = i + 10, end = i + 2 + len;
    const ord = buf.toString('ascii', t, t + 2);
    if (ord !== 'II' && ord !== 'MM') return 1;
    const le = ord === 'II';
    const r16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
    const r32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
    try {
      const ifd = t + r32(t + 4);
      if (ifd < t || ifd + 2 > end) return 1;
      const n = r16(ifd);
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (e + 12 > end) break;
        if (r16(e) === 0x0112) { const v = r16(e + 8); return v >= 1 && v <= 8 ? v : 1; }
      }
    } catch { /* damaged EXIF: treat as upright */ }
    return 1;
  }) || 1;
}

/** Split a JPEG into marker segments up to SOS. Returns { segs:[{marker, buf}], rest } */
function jpegSegments(buf) {
  const segs = [];
  return walkJpegHeader(
    buf,
    (marker, i, len) => { segs.push({ marker, buf: buf.subarray(i, i + 2 + len) }); },
    (i) => ({ segs, rest: buf.subarray(i) })
  ) || null;
}

const segIs = (s, m, sig) => s.marker === m && s.buf.toString('latin1', 4, 4 + sig.length) === sig;

/** Copy EXIF, XMP and IPTC from the original JPEG into an encoded JPEG
 *  (cjpegli/MozJPEG keep pixels + ICC but drop these). MPF (multi-picture /
 *  gain-map index) is deliberately not copied: its offsets would be invalid. */
function metaSegmentsFromJpeg(srcBuf) {
  const src = jpegSegments(srcBuf);
  if (!src) return null;
  return src.segs.filter((s) => segIs(s, 0xe1, 'Exif\0') || segIs(s, 0xe1, 'http://ns.adobe.com/') || segIs(s, 0xed, 'Photoshop 3.0') || segIs(s, 0xe2, 'ICC_PROFILE') || segIs(s, 0xe2, ISO_GAINMAP));
}

function iccSegments(icc) {
  const max = 65519 - 14, n = Math.ceil(icc.length / max), out = [];
  for (let k = 0; k < n; k++) {
    const part = icc.subarray(k * max, (k + 1) * max);
    const h = Buffer.alloc(4 + 14); h[0] = 0xff; h[1] = 0xe2; h.writeUInt16BE(part.length + 16, 2);
    h.write('ICC_PROFILE\0', 4, 'latin1'); h[16] = k + 1; h[17] = n;
    out.push({ marker: 0xe2, buf: Buffer.concat([h, part]) });
  }
  return out;
}

function transplantJpegMetadata(srcBufOrSegs, outBuf) {
  const segsIn = Array.isArray(srcBufOrSegs) ? srcBufOrSegs : metaSegmentsFromJpeg(srcBufOrSegs);
  const out = jpegSegments(outBuf);
  if (!segsIn || !out) return outBuf;
  const exif = segsIn.filter((s) => segIs(s, 0xe1, 'Exif\0'));
  const xmp = segsIn.filter((s) => segIs(s, 0xe1, 'http://ns.adobe.com/'));
  const iptc = segsIn.filter((s) => segIs(s, 0xed, 'Photoshop 3.0'));
  const icc = segsIn.filter((s) => segIs(s, 0xe2, 'ICC_PROFILE'));
  const iso = segsIn.filter((s) => segIs(s, 0xe2, ISO_GAINMAP));
  const outHasIcc = out.segs.some((s) => segIs(s, 0xe2, 'ICC_PROFILE'));
  if (!exif.length && !xmp.length && !iptc.length && !iso.length && (outHasIcc || !icc.length)) return outBuf;
  // Keep the encoder's tables/frame; drop its JFIF (Exif must follow SOI) and any APP1/APP13 it wrote.
  const keep = out.segs.filter((s) => !(s.marker === 0xe0 || s.marker === 0xe1 || s.marker === 0xed || segIs(s, 0xe2, 'MPF\0') || segIs(s, 0xe2, ISO_GAINMAP)));
  const parts = [Buffer.from([0xff, 0xd8]), ...exif.map((s) => s.buf), ...xmp.map((s) => s.buf), ...iso.map((s) => s.buf),
    ...(outHasIcc ? [] : icc.map((s) => s.buf)), ...iptc.map((s) => s.buf), ...keep.map((s) => s.buf), out.rest];
  return Buffer.concat(parts);
}

/** Offset just past the main image's end marker (EOI), or -1. Walks segments and scans. */
function jpegEnd(buf) {
  try {
    if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return -1;
    let i = 2;
    while (i + 2 <= buf.length) {
      if (buf[i] !== 0xff) { const n = buf.indexOf(0xff, i); if (n < 0) return -1; i = n; continue; }
      const m = buf[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m === 0xd9) return i + 2;
      if (m === 0x00 || (m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0xd8) { i += 2; continue; }
      if (i + 4 > buf.length) return -1;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2 || i + 2 + len > buf.length) return -1;
      i += 2 + len;
      if (m === 0xda) { // entropy-coded data: run to the next real marker
        for (;;) {
          const n = buf.indexOf(0xff, i);
          if (n < 0 || n + 1 >= buf.length) return -1;
          const x = buf[n + 1];
          if (x === 0x00 || (x >= 0xd0 && x <= 0xd7)) { i = n + 2; continue; }
          if (x === 0xff) { i = n + 1; continue; }
          i = n; break;
        }
      }
    }
  } catch {}
  return -1;
}

/** Data stored after the image (and after its gain map): Samsung extras, Android motion-photo
 *  video, camera-specific blocks. Their internal offsets count from the end of the file, so the
 *  block is carried over byte for byte. Pure padding is not kept. */
function jpegTrailer(buf, mpf) {
  let end = jpegEnd(buf);
  if (end < 0) return null;
  if (mpf && !mpf.invalid && mpf.end > end) end = mpf.end;
  if (end >= buf.length) return null;
  const t = buf.subarray(end);
  let meaningful = 0;
  for (let k = 0; k < t.length && meaningful < 16; k++) if (t[k] !== 0x00 && t[k] !== 0xff && t[k] !== 0x20 && t[k] !== 0x0a && t[k] !== 0x0d) meaningful++;
  return meaningful >= 16 ? Buffer.from(t) : null;
}

/** Decoder messages that do not mean damaged picture data (they appear in files straight from
 *  some cameras and phones): Samsung's non-standard scan header, padding bytes between header
 *  segments, an unusual JFIF version number. Everything else counts as damage. */
const BENIGN_JPEG_MSG = [
  /^Invalid SOS parameters for sequential JPEG$/,
  /^Corrupt JPEG data: \d+ extraneous bytes before marker 0x(db|e[0-9a-f]|fe|c[0-2]|dd)$/i,
  /^Warning: unknown JFIF revision number/,
];

function jpegCheckResult(r) {
  const lines = String(r.err || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (lines.some((l) => /Premature end of JPEG file/i.test(l))) return 'truncated';
  const bad = lines.filter((l) => !BENIGN_JPEG_MSG.some((re) => re.test(l)));
  if (bad.length || (r.code !== 0 && r.code !== 2) || (r.code === 2 && !lines.length)) return 'damaged';
  return lines.length ? 'quirk' : 'ok';
}

/** Multi-Picture Format (MPF): HDR gain maps (iPhone, Android Ultra HDR) and other
 *  secondary images are stored after the primary JPEG and indexed by an APP2 "MPF"
 *  segment. Returns null when absent or when the secondary images are missing
 *  (e.g. stripped by a photo service) - a dangling index is then dropped, not copied. */
function extractMpf(buf) {
  const j = jpegSegments(buf);
  if (!j) return null;
  const seg = j.segs.find((s) => segIs(s, 0xe2, 'MPF\0'));
  if (!seg) return null;
  const segPos = seg.buf.byteOffset - buf.byteOffset;
  const hdrPos = segPos + 8;
  const d = seg.buf.subarray(8);
  const le = d.toString('latin1', 0, 2) === 'II';
  const r16 = (o) => (le ? d.readUInt16LE(o) : d.readUInt16BE(o));
  const r32 = (o) => (le ? d.readUInt32LE(o) : d.readUInt32BE(o));
  try {
    const ifd = r32(4), n = r16(ifd);
    let entOff = -1, count = 0;
    for (let k = 0; k < n; k++) {
      const e = ifd + 2 + k * 12;
      if (r16(e) === 0xb002) { count = r32(e + 4) / 16; entOff = r32(e + 8); }
    }
    if (entOff < 0 || !Number.isInteger(count) || count < 2 || entOff + count * 16 > d.length) return { invalid: true };
    const secondaries = [];
    let end = 0;
    for (let k = 1; k < count; k++) {
      const o = entOff + k * 16, size = r32(o + 4), off = r32(o + 8);
      const abs = hdrPos + off;
      if (!off || size < 4 || abs + size > buf.length || buf[abs] !== 0xff || buf[abs + 1] !== 0xd8) return { invalid: true };
      secondaries.push(Buffer.from(buf.subarray(abs, abs + size)));
      end = Math.max(end, abs + size);
    }
    return { seg: Buffer.from(seg.buf), le, entOff, count, secondaries, end };
  } catch { return { invalid: true }; }
}

/** Re-attach MPF secondary images (gain map) after a newly encoded primary,
 *  rewriting the MP entry sizes/offsets for the new layout. */
function attachMpf(primary, mpf) {
  const j = jpegSegments(primary);
  if (!j || !mpf || mpf.invalid) return primary;
  const segs = j.segs.slice();
  // Place MPF after the leading APP0/APP1 block (where camera files keep it).
  let at = 0;
  while (at < segs.length && (segs[at].marker === 0xe0 || segs[at].marker === 0xe1)) at++;
  const seg = Buffer.from(mpf.seg);
  segs.splice(at, 0, { marker: 0xe2, buf: seg });
  // Patch the MP entries BEFORE assembling the file (Buffer.concat copies).
  let segPos = 2; for (let k = 0; k < at; k++) segPos += segs[k].buf.length;
  const hdrPos = segPos + 8;
  const primaryLen = 2 + segs.reduce((a, x) => a + x.buf.length, 0) + j.rest.length;
  const d = seg.subarray(8);
  const w32 = (o, v) => (mpf.le ? d.writeUInt32LE(v, o) : d.writeUInt32BE(v, o));
  w32(mpf.entOff + 4, primaryLen); w32(mpf.entOff + 8, 0);
  let pos = primaryLen;
  for (let k = 1; k < mpf.count; k++) {
    w32(mpf.entOff + k * 16 + 4, mpf.secondaries[k - 1].length);
    w32(mpf.entOff + k * 16 + 8, pos - hdrPos);
    pos += mpf.secondaries[k - 1].length;
  }
  const head = Buffer.concat([Buffer.from([0xff, 0xd8]), ...segs.map((x) => x.buf)]);
  return Buffer.concat([head, j.rest, ...mpf.secondaries]);
}

/** Rotate every MPF secondary image (HDR gain map, depth map) with the same EXIF transform
 *  as the main photo, so the gain map stays aligned after auto-rotate. Pixels are turned
 *  exactly; the small gain map is re-encoded at (at least) its original quality, and all its
 *  metadata segments (Apple/ISO gain-map XMP, ICC, ...) are kept byte for byte.
 *  Returns new secondaries, or null if any image could not be handled (then nothing is rotated). */
async function rotateSecondaries(mpf, o, tmp, scale = 1) {
  const out = [];
  for (let k = 0; k < mpf.secondaries.length; k++) {
    const src = mpf.secondaries[k];
    const j = jpegSegments(src);
    if (!j) return null;
    const inF = `sec${k}.jpg`, pnm = `sec${k}.pnm`, rot = `sec${k}r.pnm`, enc = `sec${k}r.jpg`;
    await fsp.writeFile(path.join(tmp, inF), src);
    const d = await slotted(1, () => run('djpeg', ['-outfile', pnm, inF], tmp));
    if (d.code !== 0) return null;
    const img = readPnm(await fsp.readFile(path.join(tmp, pnm)));
    let up = orientPixels(img, o);
    if (scale < 1) { // resized photo: the gain map shrinks by the same factor
      const nw = Math.max(1, Math.round(up.w * scale)), nh = Math.max(1, Math.round(up.h * scale));
      up = { w: nw, h: nh, rgba: await require('./inputs').resample(up.rgba, up.w, up.h, 4, nw, nh) };
    }
    let pnmOut;
    if (img.c === 1) {
      const g = Buffer.allocUnsafe(up.w * up.h);
      for (let i = 0, q = 0; q < g.length; i += 4, q++) g[q] = up.rgba[i];
      pnmOut = Buffer.concat([Buffer.from(`P5\n${up.w} ${up.h}\n255\n`, 'ascii'), g]);
    } else {
      const c = Buffer.allocUnsafe(up.w * up.h * 3);
      for (let i = 0, q = 0; q < c.length; i += 4, q += 3) { c[q] = up.rgba[i]; c[q + 1] = up.rgba[i + 1]; c[q + 2] = up.rgba[i + 2]; }
      pnmOut = Buffer.concat([Buffer.from(`P6\n${up.w} ${up.h}\n255\n`, 'ascii'), c]);
    }
    await fsp.writeFile(path.join(tmp, rot), pnmOut);
    const q = Math.min(98, Math.max(90, (jpegQuality(src) || 90) + 2));
    const e = await slotted(1, () => run('mozcjpeg', ['-quality', String(q), '-baseline', '-optimize', '-outfile', enc, rot], tmp));
    if (e.code !== 0) return null;
    const encB = await fsp.readFile(path.join(tmp, enc));
    const je = jpegSegments(encB);
    if (!je) return null;
    // Keep the original image's metadata segments (minus its JFIF), with orientation reset.
    const keep = exifUpright(j.segs.filter((x) => (x.marker >= 0xe1 && x.marker <= 0xef) || x.marker === 0xfe), o);
    const tables = je.segs.filter((x) => !(x.marker >= 0xe0 && x.marker <= 0xef) && x.marker !== 0xfe);
    out.push(Buffer.concat([Buffer.from([0xff, 0xd8]), ...keep.map((x) => x.buf), ...tables.map((x) => x.buf), je.rest]));
    for (const f of [inF, pnm, rot, enc]) await fsp.rm(path.join(tmp, f), { force: true });
  }
  return out;
}

function extractApp14(buf) {
  const j = jpegSegments(buf);
  return j ? j.segs.filter((s) => segIs(s, 0xee, 'Adobe')) : [];
}

function spliceApp14(jpgBuf, app14) {
  if (!app14 || !app14.length) return jpgBuf;
  const j = jpegSegments(jpgBuf);
  if (!j || j.segs.some((s) => segIs(s, 0xee, 'Adobe'))) return jpgBuf;
  let at = 0;
  while (at < j.segs.length && j.segs[at].marker >= 0xe0 && j.segs[at].marker <= 0xef) at++;
  const segs = j.segs.slice();
  segs.splice(at, 0, ...app14);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...segs.map((s) => s.buf), j.rest]);
}

function extractPngMeta(segs) {
  if (!segs || !segs.length) return null;
  const exifSeg = segs.find((s) => segIs(s, 0xe1, 'Exif\0'));
  const xmpSeg = segs.find((s) => segIs(s, 0xe1, 'http://ns.adobe.com/xap/1.0/\0'));
  const exifTiff = exifSeg && exifSeg.buf.length > 18 ? exifSeg.buf.subarray(10) : null;
  const xmp = xmpSeg && xmpSeg.buf.length > 33 ? xmpSeg.buf.subarray(33) : null;
  return exifTiff || xmp ? { exifTiff, xmp } : null;
}

/** Android Ultra HDR keeps the gain map's byte length in the main XMP (GContainer). */
function fixContainerLengths(segs, secondaries) {
  return segs.map((s) => {
    if (!segIs(s, 0xe1, 'http://ns.adobe.com/xap/1.0/\0') || !/Item:Length/.test(s.buf.toString('latin1'))) return s;
    let n = 0;
    const body = s.buf.subarray(4).toString('latin1').replace(/<rdf:li[^>]*?\/>|<rdf:li[^>]*?>[\s\S]*?<\/rdf:li>/g, (li) => {
      if (!/Item:Semantic=["'](GainMap|Depth|Confidence)["']|<Item:Semantic>\s*(GainMap|Depth|Confidence)\s*<\/Item:Semantic>/.test(li)) return li;
      const sec = secondaries[n++];
      if (!sec) return li;
      return li
        .replace(/(Item:Length=["'])\d+(["'])/, `$1${sec.length}$2`)
        .replace(/(<Item:Length>)\s*\d+\s*(<\/Item:Length>)/, `$1${sec.length}$2`);
    });
    const b = Buffer.from(body, 'latin1');
    if (b.length + 2 > 0xffff) return s;
    const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(b.length + 2, 2);
    return { marker: 0xe1, buf: Buffer.concat([h, b]) };
  });
}

/** Insert (or replace) a PixelPress COM marker so later runs can recognise optimized files. */
function addComment(buf, text) {
  const j = jpegSegments(buf);
  if (!j) return buf;
  const segs = j.segs.filter((x) => !(x.marker === 0xfe && x.buf.toString('latin1', 4, 14) === 'PixelPress'));
  const body = Buffer.from(text, 'latin1');
  const h = Buffer.from([0xff, 0xfe, 0, 0]); h.writeUInt16BE(body.length + 2, 2);
  let at = 0; while (at < segs.length && segs[at].marker >= 0xe0 && segs[at].marker <= 0xef) at++;
  segs.splice(at, 0, { marker: 0xfe, buf: Buffer.concat([h, body]) });
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...segs.map((x) => x.buf), j.rest]);
}

/** Who already optimized this JPEG? Returns 'PixelPress', 'JPEGmini' or null. */
function optimizedBy(buf) {
  return walkJpegHeader(buf, (m, i, len) => {
    if (m !== 0xfe) return undefined;
    const t = buf.toString('latin1', i + 4, i + 2 + len);
    if (t.startsWith('PixelPress')) return 'PixelPress';
    if (/Optimized by JPEGmini/i.test(t)) return 'JPEGmini';
  }) || null;
}

/** Everything a JPEG result needs before it is scored or saved: original EXIF/XMP/IPTC/ICC,
 *  and the HDR gain map / MPF images when the original still has them. */
function finalizeJpeg(ctx, out) {
  let b = transplantJpegMetadata(ctx.metaSegs || [], out);
  const j = jpegSegments(b);
  if (j && j.segs.some((x) => segIs(x, 0xe2, 'MPF\0'))) { // never ship a dangling MPF index
    b = Buffer.concat([Buffer.from([0xff, 0xd8]), ...j.segs.filter((x) => !segIs(x, 0xe2, 'MPF\0')).map((x) => x.buf), j.rest]);
  }
  b = addComment(b, `PixelPress ${APP_VERSION} t=${ctx.gates ? ctx.gates.target : ''}`);
  if (ctx.mpf && !ctx.mpf.invalid) b = attachMpf(b, ctx.mpf);
  if (ctx.trailer) b = Buffer.concat([b, ctx.trailer]); // offsets inside it count from the file end
  return b;
}

/** EXIF (eXIf / ImageMagick raw profile), XMP (iTXt) and ICC (iCCP) from a PNG, as JPEG segments. */
function pngMetaSegments(buf) {
  const out = [];
  if (!buf || buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return out;
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    if (i + 12 + len > buf.length) break;
    const type = buf.toString('latin1', i + 4, i + 8), d = buf.subarray(i + 8, i + 8 + len);
    if (type === 'IEND') break;
    try {
      if (type === 'eXIf' && len > 8) {
        const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), d]);
        if (body.length + 2 <= 0xffff && !out.some((x) => segIs(x, 0xe1, 'Exif\0'))) {
          const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(body.length + 2, 2); out.push({ marker: 0xe1, buf: Buffer.concat([h, body]) });
        }
      } else if ((type === 'zTXt' || type === 'tEXt' || type === 'iTXt') && /^Raw profile type (exif|APP1)\0/.test(d.toString('latin1', 0, 26))) {
        // ImageMagick/GIMP: "\nexif\n   <len>\n<hex>"
        const z = d.indexOf(0);
        let txt = '';
        if (z >= 0) {
          if (type === 'zTXt' && z + 2 <= d.length) txt = zlib.inflateSync(d.subarray(z + 2)).toString('latin1');
          else if (type === 'tEXt') txt = d.subarray(z + 1).toString('latin1');
          else if (type === 'iTXt' && z + 3 <= d.length) {
            const langEnd = d.indexOf(0, z + 3);
            const p = langEnd >= 0 ? d.indexOf(0, langEnd + 1) : -1;
            if (p >= 0) txt = (d[z + 1] ? zlib.inflateSync(d.subarray(p + 1)) : d.subarray(p + 1)).toString('latin1');
          }
        }
        const lines = txt.split('\n').filter(Boolean);
        let raw = Buffer.from(lines.slice(2).join('').replace(/\s+/g, ''), 'hex');
        if (raw.length && raw.toString('latin1', 0, 6) !== 'Exif\0\0') raw = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), raw]);
        if (raw.length > 6 && raw.length + 2 <= 0xffff && !out.some((x) => x.marker === 0xe1 && x.buf.toString('latin1', 4, 8) === 'Exif')) {
          const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(raw.length + 2, 2); out.push({ marker: 0xe1, buf: Buffer.concat([h, raw]) });
        }
      } else if (type === 'iTXt' && d.toString('latin1', 0, 18) === 'XML:com.adobe.xmp\0') {
        const comp = d[18], langEnd = d.indexOf(0, 20), p = langEnd >= 0 ? d.indexOf(0, langEnd + 1) : -1;
        if (p >= 0) {
          const xmp = comp ? zlib.inflateSync(d.subarray(p + 1)) : d.subarray(p + 1);
          const body = Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), xmp]);
          if (body.length + 2 <= 0xffff) { const h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(body.length + 2, 2); out.push({ marker: 0xe1, buf: Buffer.concat([h, body]) }); }
        }
      } else if (type === 'iCCP') {
        const z = d.indexOf(0);
        if (z >= 0 && z + 2 <= d.length) out.push(...iccSegments(zlib.inflateSync(d.subarray(z + 2))));
      }
    } catch {}
    i += 12 + len;
  }
  return out;
}

/** Parse binary PPM (P6) / PGM (P5). */
function readPnm(buf) {
  let i = 0; const tok = [];
  while (tok.length < 4 && i < buf.length) {
    while (i < buf.length && /\s/.test(String.fromCharCode(buf[i]))) i++;
    if (i < buf.length && buf[i] === 0x23) { while (i < buf.length && buf[i] !== 0x0a) i++; continue; }
    let t = ''; while (i < buf.length && !/\s/.test(String.fromCharCode(buf[i]))) t += String.fromCharCode(buf[i++]);
    if (t) tok.push(t);
  }
  i++;
  if (tok.length < 4 || (tok[0] !== 'P6' && tok[0] !== 'P5') || +tok[3] !== 255) throw new Error('unsupported PNM');
  return { w: +tok[1], h: +tok[2], c: tok[0] === 'P6' ? 3 : 1, data: buf.subarray(i) };
}

/** Same transform as orientPixels, but keeps the source layout (1 or 3 bytes per pixel). */
function orientRaw(img, o) {
  const { w: W, h: H, c, data } = img;
  if (!(o > 1 && o <= 8)) return { w: W, h: H, c, data };
  const swap = o >= 5;
  const w2 = swap ? H : W, h2 = swap ? W : H;
  const out = Buffer.allocUnsafe(w2 * h2 * c);
  const [x0, y0, dxx, dyx, dxy, dyy] = { 2: [W - 1, 0, -1, 0, 0, 1], 3: [W - 1, H - 1, -1, 0, 0, -1], 4: [0, H - 1, 1, 0, 0, -1], 5: [0, 0, 0, 1, 1, 0],
    6: [0, H - 1, 0, -1, 1, 0], 7: [W - 1, H - 1, 0, -1, -1, 0], 8: [W - 1, 0, 0, 1, -1, 0] }[o];
  if (o === 4) { // rows in reverse order: whole-row copies
    for (let y2 = 0; y2 < h2; y2++) data.copy(out, y2 * w2 * c, (H - 1 - y2) * W * c, (H - y2) * W * c);
    return { w: w2, h: h2, c, data: out };
  }
  const step = (dyx * W + dxx) * c;
  for (let y2 = 0, di = 0; y2 < h2; y2++) {
    let si = ((y0 + y2 * dyy) * W + (x0 + y2 * dxy)) * c;
    if (c === 3) for (let x2 = 0; x2 < w2; x2++, si += step, di += 3) { out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2]; }
    else for (let x2 = 0; x2 < w2; x2++, si += step, di++) out[di] = data[si];
  }
  return { w: w2, h: h2, c, data: out };
}

/** Apply an EXIF orientation (2-8) to raw pixels. Returns RGBA, exact (no resampling). */
function orientPixels(img, o) {
  const { w: W, h: H, c, data } = img;
  const swap = o >= 5;
  const w2 = swap ? H : W, h2 = swap ? W : H;
  const out = Buffer.allocUnsafe(w2 * h2 * 4);
  // Source position of output pixel (x2, y2) is linear in x2 and y2: start + x2*dx + y2*dy.
  const T = { 2: [W - 1, 0, -1, 0, 0, 1], 3: [W - 1, H - 1, -1, 0, 0, -1], 4: [0, H - 1, 1, 0, 0, -1], 5: [0, 0, 0, 1, 1, 0],
    6: [0, H - 1, 0, -1, 1, 0], 7: [W - 1, H - 1, 0, -1, -1, 0], 8: [W - 1, 0, 0, 1, -1, 0] }[o] || [0, 0, 1, 0, 0, 1];
  const [x0, y0, dxx, dyx, dxy, dyy] = T; // x = x0 + x2*dxx + y2*dxy ; y = y0 + x2*dyx + y2*dyy
  const step = (dyx * W + dxx) * c;
  for (let y2 = 0, di = 0; y2 < h2; y2++) {
    let si = ((y0 + y2 * dyy) * W + (x0 + y2 * dxy)) * c;
    if (c === 3) for (let x2 = 0; x2 < w2; x2++, si += step, di += 4) { out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2]; out[di + 3] = 255; }
    else for (let x2 = 0; x2 < w2; x2++, si += step, di += 4) { out[di] = out[di + 1] = out[di + 2] = data[si]; out[di + 3] = 255; }
  }
  return { w: w2, h: h2, rgba: out };
}

/** Copy of the EXIF segments with Orientation = 1 and (for 90-degree turns) pixel dimensions swapped. */
function exifUpright(segs, o) {
  return segs.map((s) => {
    if (segIs(s, 0xe1, 'http://ns.adobe.com/xap/1.0/\0')) {
      // XMP may carry its own orientation; set it to 1 too (same length, so no size change).
      const x = s.buf.toString('latin1').replace(/(tiff:Orientation\s*=\s*["'])[1-8](["'])/g, '$11$2').replace(/(<tiff:Orientation>)[1-8](<\/tiff:Orientation>)/g, '$11$2');
      return { marker: s.marker, buf: Buffer.from(x, 'latin1') };
    }
    if (!segIs(s, 0xe1, 'Exif\0')) return s;
    const b = Buffer.from(s.buf); const t = 10;
    try {
      const ord = b.toString('latin1', t, t + 2);
      if (ord !== 'II' && ord !== 'MM') return s;
      const le = ord === 'II';
      const r16 = (p) => (le ? b.readUInt16LE(p) : b.readUInt16BE(p)), r32 = (p) => (le ? b.readUInt32LE(p) : b.readUInt32BE(p));
      const w16 = (p, v) => (le ? b.writeUInt16LE(v, p) : b.writeUInt16BE(v, p)), w32 = (p, v) => (le ? b.writeUInt32LE(v, p) : b.writeUInt32BE(v, p));
      const walk = (ifd, cb) => {
        if (t + ifd < t || t + ifd + 2 > b.length) return;
        const n = r16(t + ifd);
        for (let k = 0; k < n; k++) {
          const e = t + ifd + 2 + k * 12;
          if (e + 12 > b.length) break;
          cb(e);
        }
      };
      let exifIfd = 0;
      const ifd0 = r32(t + 4);
      walk(ifd0, (e) => {
        const tag = r16(e);
        if (tag === 0x0112) { if (r16(e + 2) === 4) w32(e + 8, 1); else w16(e + 8, 1); }
        if (tag === 0x8769) exifIfd = r32(e + 8);
      });
      // Drop the embedded EXIF thumbnail (IFD1): it is stored in the old orientation, and with the
      // tag now 1, Windows Explorer and other viewers would show it sideways or mirrored.
      try {
        const nextPtr = t + ifd0 + 2 + r16(t + ifd0) * 12;
        if (nextPtr + 4 <= b.length) w32(nextPtr, 0);
      } catch {}
      if (exifIfd && o >= 5) {
        try {
          let pw = null, ph = null;
          walk(exifIfd, (e) => { if (r16(e) === 0xa002) pw = e; if (r16(e) === 0xa003) ph = e; });
          if (pw && ph) {
            const get = (e) => (r16(e + 2) === 3 ? r16(e + 8) : r32(e + 8));
            const put = (e, v) => (r16(e + 2) === 3 ? w16(e + 8, v) : w32(e + 8, v));
            const a = get(pw), c = get(ph); put(pw, c); put(ph, a);
          }
        } catch {}
      }
    } catch { return s; }
    return { marker: s.marker, buf: b };
  });
}

function pngHasChunkBeforeIdat(buf, target) {
  if (!buf || buf.length < 26 || buf.readUInt32BE(0) !== 0x89504e47) return false;
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    if (i + 12 + len > buf.length) break;
    const type = buf.toString('latin1', i + 4, i + 8);
    if (type === target) return true;
    if (type === 'IDAT' || type === 'IEND') break;
    i += 12 + len;
  }
  return false;
}

function pngHasAlpha(buf) {
  if (!buf || buf.length < 26 || buf.readUInt32BE(0) !== 0x89504e47) return false;
  const ct = buf[25];
  if (ct === 4 || ct === 6) return true;
  return pngHasChunkBeforeIdat(buf, 'tRNS');
}

const pngHasIcc = (buf) => pngHasChunkBeforeIdat(buf, 'iCCP');

function jpegComponents(buf) {
  return walkJpegHeader(buf, (m, i, len) => (isSof(m) && len >= 8 ? buf[i + 9] : undefined)) || 0;
}

/** Arithmetic-coded, lossless or 12-bit JPEGs: Jpegli can't read them; decode with djpeg first. */
function jpegNeedsDecode(buf) {
  return walkJpegHeader(buf, (m, i, len) => (isSof(m) && len >= 3 ? !(m === 0xc0 || m === 0xc1 || m === 0xc2) || buf[i + 4] !== 8 : undefined)) || false;
}

/** Chroma subsampling of a JPEG: '444', '422', '420', 'gray' or 'other'. */
function jpegSampling(buf) {
  return walkJpegHeader(buf, (m, i, len) => {
    if (!isSof(m) || len < 8) return undefined;
    const n = buf[i + 9];
    if (n === 1) return 'gray';
    if (n !== 3 || len < 17) return 'other';
    const y = buf[i + 11], rest = [buf[i + 14], buf[i + 17]];
    if (rest.some((v) => v !== 0x11)) return 'other';
    return y === 0x11 ? '444' : y === 0x21 ? '422' : y === 0x22 ? '420' : 'other';
  }) || 'other';
}

/** Pixel dimensions from the file header (JPEG SOF, PNG IHDR, HEIF ispe). */
function imageDims(buf) {
  try {
    if (!buf || buf.length < 4) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      return walkJpegHeader(buf, (m, i, len) => (isSof(m) && len >= 7 ? { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) } : undefined)) || null;
    } else if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    } else {
      const k = buf.indexOf('ispe');
      if (k > 0 && k + 16 <= buf.length) return { w: buf.readUInt32BE(k + 8), h: buf.readUInt32BE(k + 12) };
    }
  } catch {}
  return null;
}

function memEstimate(dims, speed) {
  const mp = dims ? (dims.w * dims.h) / 1e6 : 12;
  // Instant runs no quality checker: measured peaks are ~10 MB/MP (Jpegli) and, for rotated
  // photos, ~15 MB/MP of pixel buffers here. 30 MB/MP leaves room; the old 150 MB/MP figure
  // let only two 24 MP photos run at once on a 16 GB machine.
  if (speed === 'instant') return Math.round(mp * 30e6 + 150e6);
  // ppscore: ~95 MB/MP (low-memory, 1 worker) up to ~140 MB/MP with 3 workers; + encoders.
  return Math.round(mp * (mp > 16 && os.totalmem() < 15.5e9 ? 105 : 150) * 1e6 + 200e6);
}

// Estimated IJG quality of a JPEG's luminance table (Apple and camera tables land close to it).
const STD_LUMA = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const STD_SUM = STD_LUMA.reduce((a, b) => a + b, 0);
const ZZ15 = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4]; // first 15 zig-zag positions
const STD_LO = ZZ15.reduce((a, i) => a + STD_LUMA[i], 0);

function jpegQuality(buf) {
  try {
    const r = walkJpegHeader(buf, (m, i, len) => {
      if (m !== 0xdb) return undefined;
      let q = i + 4; const end = i + 2 + len;
      while (q < end) {
        const prec = buf[q] >> 4, id = buf[q] & 15; q++;
        const sz = prec ? 128 : 64;
        if (q + sz > end) break;
        let sum = 0;
        for (let k = 0; k < 64; k++) sum += prec ? buf.readUInt16BE(q + 2 * k) : buf[q + k];
        const base = q;
        q += sz;
        if (id === 0) {
          // Whole table and its low-frequency corner (first 15 zig-zag entries, which decide what
          // is visible). Camera tables differ from the standard shape, so trust the better of the two.
          const tq = (sc) => (sc <= 100 ? (200 - sc) / 2 : 5000 / sc);
          let lo = 0;
          for (let k = 0; k < 15; k++) lo += prec ? buf.readUInt16BE(base + 2 * k) : buf[base + k];
          return Math.round(Math.max(tq((sum / STD_SUM) * 100), tq((lo / STD_LO) * 100)));
        }
      }
      return undefined;
    });
    return r != null ? r : null;
  } catch {}
  return null;
}

/** Camera maker from EXIF IFD0 (tag 0x010F), or null. */
function exifMake(segs) {
  const s = (segs || []).find((x) => segIs(x, 0xe1, 'Exif\0'));
  if (!s) return null;
  try {
    const b = s.buf, t = 10, le = b.toString('latin1', t, t + 2) === 'II';
    const r16 = (p) => (le ? b.readUInt16LE(p) : b.readUInt16BE(p)), r32 = (p) => (le ? b.readUInt32LE(p) : b.readUInt32BE(p));
    const ifd = r32(t + 4), n = r16(t + ifd);
    for (let k = 0; k < n; k++) {
      const e = t + ifd + 2 + k * 12;
      if (r16(e) !== 0x010f) continue;
      const cnt = r32(e + 4), at = cnt > 4 ? t + r32(e + 8) : e + 8;
      return b.toString('latin1', at, at + cnt).replace(/\0.*$/, '').trim() || null;
    }
  } catch {}
  return null;
}

/** Screenshot / graphic test for JPEGs without a camera maker in EXIF (photos with one are never
 *  flagged). Text and interface edges show JPEG artifacts much sooner than photo detail. */
async function looksLikeGraphic(ctx) {
  const pre = ctx.graphicPnm;
  ctx.graphicPnm = null;
  const cleanup = () => (pre ? fsp.rm(path.join(ctx.tmp, pre), { force: true }).catch(() => {}) : Promise.resolve());
  if ((!ctx.wasJpeg && !ctx.isJpeg) || (ctx.hadMake != null ? ctx.hadMake : exifMake(ctx.metaSegs))) { await cleanup(); return false; }
  let pnm = pre;
  if (!pnm || !fs.existsSync(path.join(ctx.tmp, pnm))) {
    if (!ctx.isJpeg) return false;
    const r = await slotted(1, () => run('djpeg', ['-scale', '1/4', '-pnm', '-outfile', 'g.pnm', ctx.inName], ctx.tmp));
    if (r.code !== 0) return false;
    pnm = 'g.pnm';
  }
  let img;
  try { img = readPnm(await fsp.readFile(path.join(ctx.tmp, pnm))); }
  finally { await fsp.rm(path.join(ctx.tmp, pnm), { force: true }).catch(() => {}); }
  const { w, h, c, data } = img;
  const n = w * h;
  if (n < 64) return false;
  // Share of pixels in the 8 most common exact colours: interfaces and text sit on large areas of
  // one exact colour, photos never do (noise, gradients). Measured at this 1/4 scale: photos
  // (112 originals + 40 downscaled EXIF-less copies) at most 0.22, screenshots at least 0.67.
  const counts = new Map();
  for (let i = 0; i < n; i++) {
    const o = i * c, key = c === 1 ? data[o] : (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const top = [...counts.values()].sort((x, y) => y - x).slice(0, 8).reduce((x, y) => x + y, 0) / n;
  if (top < 0.45) return false;
  // The 5,000-photo reference run flagged 4.7 % of photos without camera data: pictures with a
  // large clipped sky, studio background or black area. Those still contain tens of thousands of
  // distinct colours (median 31,775 at this scale); screenshots have a few thousand at most
  // (495-3,805 measured). Black-and-white photos have at most 256 by nature, so for them only a
  // very flat picture (85 % in 8 tones, e.g. a text page) counts.
  if (counts.size > 8000) return false;
  let gray = c === 1;
  if (!gray) { gray = true; for (const k of counts.keys()) { if (((k >> 16) & 255) !== ((k >> 8) & 255) || ((k >> 8) & 255) !== (k & 255)) { gray = false; break; } } }
  return gray ? top >= 0.85 : true;
}

module.exports = {
  INPUT_EXT,
  HEIC_EXT,
  ISO_GAINMAP,
  sniff,
  walkJpegHeader,
  jpegOrientation,
  jpegSegments,
  segIs,
  metaSegmentsFromJpeg,
  iccSegments,
  transplantJpegMetadata,
  jpegEnd,
  jpegTrailer,
  jpegCheckResult,
  extractMpf,
  attachMpf,
  rotateSecondaries,
  extractApp14,
  spliceApp14,
  extractPngMeta,
  fixContainerLengths,
  addComment,
  optimizedBy,
  finalizeJpeg,
  pngMetaSegments,
  readPnm,
  orientRaw,
  orientPixels,
  exifUpright,
  pngHasChunkBeforeIdat,
  pngHasAlpha,
  pngHasIcc,
  jpegComponents,
  jpegNeedsDecode,
  jpegSampling,
  imageDims,
  memEstimate,
  jpegQuality,
  exifMake,
  looksLikeGraphic,
};
