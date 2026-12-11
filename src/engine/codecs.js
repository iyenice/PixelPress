'use strict';
const { nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { spawn } = require('child_process');
const heic = require('../heic');
const {
  NULDEV,
  CHILDREN,
  exe,
  hasBin,
  recordProfile,
  run,
  tail,
  slotted,
  mkWorkDir,
  sha256File,
} = require('./runtime');
const {
  HEIC_EXT,
  sniff,
  jpegOrientation,
  segIs,
  metaSegmentsFromJpeg,
  iccSegments,
  transplantJpegMetadata,
  jpegTrailer,
  jpegCheckResult,
  extractMpf,
  rotateSecondaries,
  extractApp14,
  spliceApp14,
  extractPngMeta,
  fixContainerLengths,
  finalizeJpeg,
  pngMetaSegments,
  readPnm,
  orientRaw,
  exifUpright,
  pngHasAlpha,
  pngHasIcc,
  jpegComponents,
  jpegNeedsDecode,
  jpegSampling,
  imageDims,
  exifMake,
  looksLikeGraphic,
} = require('./media');
const {
  WEBP_EXT, TIFF_EXT, resizeTarget, resample, metaPolicy, applyMetaPolicy, minimalExifTiff, exifSetDims, exifSegOf, xmpSegOf,
  rewriteJpegMeta, decodeWebp, decodeTiff,
} = require('./inputs');

// ---------------------------------------------------------------- quality presets
// target: SSIMULACRA2 score. baMax: Butteraugli max-norm limit (final validation).
// grainMin: 10th-percentile fraction of fine grain/texture energy kept in noisy tiles.
function qualityGates(opts) {
  const t = opts.target;
  return {
    target: t,
    baMax: opts.baMax != null ? opts.baMax : +(1.4 + Math.max(0, 90 - t) * 0.1).toFixed(2),
    grainMin: opts.grainMin != null ? opts.grainMin : +(0.92 - Math.max(0, 90 - t) * 0.022).toFixed(3),
  };
}

const SPEED = {
  // Instant: one Jpegli encode at the measured setting for the target (d 1.6 at Auto), no scoring.
  instant:  { probes: 0, probesOther: 0, tol: 0, butteraugli: false, oneShot: true },
  fast:     { probes: 3, probesOther: 0, tol: 2.0, butteraugli: false },
  balanced: { probes: 4, probesOther: 3, tol: 1.2, butteraugli: true },
  max:      { probes: 7, probesOther: 7, tol: 0.4, butteraugli: true },
};

/** Decode with Chromium (nativeImage) and write a binary PPM for MozJPEG,
 *  whose old cjpeg build only reads PPM/BMP/Targa. */
async function writePPM(srcInTmp, ppmPath) {
  const img = nativeImage.createFromPath(srcInTmp);
  if (img.isEmpty()) throw new Error('decode failed');
  const { width, height } = img.getSize();
  const bgra = img.toBitmap();
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`, 'ascii');
  const rgb = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0, j = 0; i < bgra.length; i += 4, j += 3) {
    rgb[j] = bgra[i + 2]; rgb[j + 1] = bgra[i + 1]; rgb[j + 2] = bgra[i];
  }
  await fsp.writeFile(ppmPath, Buffer.concat([header, rgb]));
}

// ---------------------------------------------------------------- scorer
// One ppscore process per image: decodes the original once, keeps its SSIMULACRA2
// reference data in memory, and scores each candidate path written to stdin.
class Scorer {
  constructor(tmp, refName) {
    this.tmp = tmp; this.refName = refName; this.queue = []; this.buf = ''; this.dead = false; this.proc = null;
    this.native = hasBin('ppscore');
    this.threads = 3;
    this.bigRam = os.totalmem() >= 15.5e9;
  }
  // Started lazily: photos that need no scoring never spawn a checker.
  start() {
    if (this.proc || !this.native) return this.ready || Promise.resolve();
    // >= 16 GB RAM: 3 workers even for 24-48 MP photos (the memory budget limits concurrency);
    // smaller machines let ppscore pick its low-memory single-worker mode above 16 MP.
    this.proc = spawn(exe('ppscore'), this.bigRam ? [this.refName, '--threads', '3'] : [this.refName], { cwd: this.tmp, windowsHide: true });
    CHILDREN.add(this.proc);
    const untrack = () => CHILDREN.delete(this.proc);
    this.proc.on('close', untrack);
    this.proc.on('error', untrack);
    this.exited = new Promise((res) => this.proc.on('close', res));
    this.ready = new Promise((res, rej) => {
      this.queue.push({
        res: (l) => {
          const m = /^READY (\d+) (\d+)/.exec(l);
          if (!m) return rej(new Error('quality checker: ' + l));
          this.threads = this.bigRam || (+m[1] * +m[2]) / 1e6 <= 16 ? 3 : 1; // matches ppscore's worker count
          res();
        },
        rej,
      });
    });
    this.ready.catch(() => {}); // surfaced through score(); never an unhandled rejection
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
        const w = this.queue.shift(); if (w) w.res(line);
      }
    });
    // Always drain stderr so warnings from libjxl/libpng/lcms can never fill the OS pipe buffer and deadlock.
    this.errTail = '';
    if (this.proc.stderr) {
      this.proc.stderr.on('data', (d) => { this.errTail = (this.errTail + d).slice(-2048); });
    }
    this.proc.stdin.on('error', () => {});
    const fail = (e) => { this.dead = true; while (this.queue.length) this.queue.shift().rej(e); };
    this.proc.on('error', fail);
    this.proc.on('close', () => fail(new Error('quality checker exited')));
    return this.ready;
  }
  async score(file, withBa = false, timeoutMs = 10 * 60 * 1000) {
    if (!this.native) return this.scoreCli(file);
    await this.start();
    const t0 = Date.now();
    // ppscore runs 3 blur threads; Butteraugli adds more work. Reserve slots accordingly.
    const line = await slotted(this.threads, () => new Promise((res, rej) => {
      if (this.dead) return rej(new Error('quality checker not running'));
      const entry = { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } };
      const timer = setTimeout(() => {
        try { this.proc.kill(); } catch {}
        entry.rej(new Error('quality checker timed out'));
      }, timeoutMs);
      this.queue.push(entry);
      this.proc.stdin.write((withBa ? 'BA ' : '') + file + '\n');
    }));
    recordProfile(withBa ? 'score+ba' : 'score', Date.now() - t0);
    const m = line.split(/\s+/);
    if (m[0] !== 'OK') throw new Error('quality check failed: ' + line);
    return { s2: +m[1], ba: +m[2], ba3: +m[3], grain: +m[4], grainLow: +m[5] };
  }
  async scoreCli(file) { // fallback when ppscore is unavailable
    const s = await slotted(1, () => run('ssimulacra2', [this.refName || 'in', file], this.tmp));
    const m = /(-?\d+(?:\.\d+)?)\s*$/.exec(s.out.trim());
    if (s.code !== 0 || !m) throw new Error('quality check failed');
    return { s2: parseFloat(m[1]), ba: -1, ba3: -1, grain: 1, grainLow: 0 };
  }
  // Resolves once the checker has exited, so its temp files can be deleted safely.
  async close() {
    if (!this.proc) return;
    try { if (!this.dead) { this.proc.stdin.write('quit\n'); this.proc.stdin.end(); } } catch {}
    const t = setTimeout(() => { try { this.proc.kill(); } catch {} }, 5000);
    await this.exited; clearTimeout(t);
  }
}

// ---------------------------------------------------------------- encoders
// Each lossy encoder exposes a quality knob k where higher k = higher quality,
// a predicted starting point for a SSIMULACRA2 target, and its local slope
// (score points per knob unit) used by the secant search.
/** Jpegli progressive packing level (-p 0/1/2): 'auto' uses faster -p 1 in Instant and smallest -p 2 otherwise. */
function jpegliProgLevel(opts) {
  if (opts && opts.progressive === false) return '0';
  const p = opts ? opts.progressiveLevel : undefined;
  if (p === 0 || p === '0' || p === 'fastest') return '0';
  if (p === 1 || p === '1' || p === 'faster') return '1';
  if (p === 2 || p === '2' || p === 'smallest') return '2';
  return opts && opts.speed === 'instant' ? '1' : '2';
}

const ENCODERS = {
  jpegli: {
    label: 'Jpegli', ext: '.jpg', family: 'jpg', alpha: false,
    range: [-6.0, -0.2], step: 0.03, slope: 6.0, // k = -distance
    predict: (t) => -Math.min(5, Math.max(0.25, 0.72 * Math.exp((90 - t) * 0.08))), // ~1.6 at 80, measured median on iPhone/camera JPEGs
    show: (k) => `d ${(-k).toFixed(2)}`,
    encode: (ctx, k, out) => {
      const a = [ctx.inName, out, '-d', (-k).toFixed(3), '-p', jpegliProgLevel(ctx.opts)];
      if (ctx.opts.chroma444) a.push('--chroma_subsampling=444');
      return run('cjpegli', a, ctx.tmp);
    },
  },
  mozjpeg: {
    label: 'MozJPEG', ext: '.jpg', family: 'jpg', alpha: false,
    range: [30, 99], step: 1, int: true, slope: 0.8,
    predict: (t) => Math.round(Math.min(97, Math.max(40, 92 - (90 - t) * 0.9))), // ~83 at 80
    show: (k) => `q ${k}`,
    // JPEG sources are read directly by cjpeg (same libjpeg-turbo decode the scorer uses as
    // its reference). If this cjpeg build can't read JPEG, fall back to a Chromium (libjpeg-turbo)
    // decode to PPM. HEIC: exact pixels from the HEIC decoder. EXIF/ICC are transplanted after.
    prepare: async (ctx) => {
      if (ctx.ppm || ctx.isJpeg) return;
      if (!fs.existsSync(path.join(ctx.tmp, 'src.ppm'))) await writePPM(path.join(ctx.tmp, ctx.inName), path.join(ctx.tmp, 'src.ppm'));
      ctx.ppm = 'src.ppm';
    },
    encode: (ctx, k, out) => {
      const a = ['-quality', String(k), '-optimize'];
      if (ctx.opts.progressive && jpegliProgLevel(ctx.opts) !== '0') a.push('-progressive');
      if (ctx.opts.chroma444 || ctx.src444) a.push('-sample', '1x1');
      const go = (input) => run('mozcjpeg', [...a, '-outfile', out, input], ctx.tmp);
      if (ctx.isJpeg && !ctx.ppm) {
        return go(ctx.inName).then(async (r) => {
          if (r.code === 0 && fs.existsSync(path.join(ctx.tmp, out))) return r;
          await writePPM(path.join(ctx.tmp, ctx.inName), path.join(ctx.tmp, 'src.ppm'));
          ctx.ppm = 'src.ppm';
          return go(ctx.ppm);
        });
      }
      return go(ctx.ppm);
    },
  },
  webp: {
    label: 'WebP', ext: '.webp', family: 'webp', alpha: true,
    range: [30, 100], step: 1, int: true, slope: 0.6,
    predict: (t) => Math.round(Math.min(98, Math.max(40, 90 - (90 - t) * 1.3))),
    show: (k) => `q ${k}`,
    encode: (ctx, k, out) => run('cwebp', ['-q', String(k), '-m', '6', '-sharp_yuv', '-mt', '-metadata', 'all', '-quiet', ctx.inName, '-o', out], ctx.tmp),
    decode: (ctx, file, png) => run('dwebp', [file, '-o', png], ctx.tmp),
  },
  avif: {
    label: 'AVIF', ext: '.avif', family: 'avif', alpha: true,
    range: [20, 99], step: 1, int: true, slope: 0.5,
    predict: (t) => Math.round(Math.min(97, Math.max(30, 86 - (90 - t) * 1.5))),
    show: (k) => `q ${k}`,
    encode: (ctx, k, out) => run('avifenc', ['-q', String(k), '-s', String(ctx.opts.avifSpeed), '-j', 'all', ...(ctx.exifFile ? ['--exif', ctx.exifFile] : []), ctx.inName, out], ctx.tmp),
    decode: (ctx, file, png) => run('avifdec', [file, png], ctx.tmp),
  },
  jxl: {
    label: 'JPEG XL', ext: '.jxl', family: 'jxl', alpha: true,
    range: [-6.0, -0.2], step: 0.03, slope: 8.0,
    predict: (t) => -Math.min(5, Math.max(0.25, 0.75 * Math.exp((90 - t) * 0.1))),
    show: (k) => `d ${(-k).toFixed(2)}`,
    encode: (ctx, k, out) => run('cjxl', [ctx.inName, out, '-d', (-k).toFixed(3), '-e', '7', '--lossless_jpeg=0', '--quiet'], ctx.tmp),
    decode: (ctx, file, png) => run('djxl', [file, png, '--quiet'], ctx.tmp),
  },
};

// Lossless candidates (score = 100 by construction)
const LOSSLESS = {
  png: {
    label: 'PNG (oxipng)', ext: '.png', family: 'png', forPng: true,
    encode: (ctx, out) => {
      const raw = ctx.opts.oxipngLevel != null && Number.isFinite(+ctx.opts.oxipngLevel) ? +ctx.opts.oxipngLevel : 2;
      return run('oxipng', ['-o', String(Math.min(6, Math.max(0, Math.round(raw)))), '--strip', ctx.metaStripped ? 'all' : 'safe', '--alpha', '-q', '--out', out, ctx.inName], ctx.tmp);
    },
  },
  jxl: {
    label: 'JPEG XL lossless', ext: '.jxl', family: 'jxl', forPng: true, forJpeg: true,
    // For JPEG input cjxl does bit-exact, reversible JPEG recompression by default.
    encode: (ctx, out) => run('cjxl', ctx.isJpeg ? [ctx.inName, out, '--quiet'] : [ctx.inName, out, '-d', '0', '-e', '7', '--quiet'], ctx.tmp),
  },
  webp: {
    label: 'WebP lossless', ext: '.webp', family: 'webp', forPng: true,
    encode: (ctx, out) => run('cwebp', ['-lossless', '-z', '9', '-mt', '-metadata', 'all', '-quiet', ctx.inName, '-o', out], ctx.tmp),
  },
};

const COMPAT_RANK = { jpg: 0, png: 0, webp: 1, avif: 2, jxl: 3 };

async function scoreCandidate(ctx, enc, file, withBa = false) {
  let cmp = file;
  if (enc.decode) {
    cmp = file + '.png';
    const d = await slotted(1, () => enc.decode(ctx, file, cmp));
    if (d.code !== 0) throw new Error(`${enc.label}: could not decode output for scoring`);
  }
  return ctx.scorer.score(cmp, withBa);
}

// ---------------------------------------------------------------- crop proxy
// Searching on the whole photo is slow (a 24 MP score takes seconds). A mosaic of 16 crops spread
// evenly over the frame predicts the full-image SSIMULACRA2 score closely: measured on 30 of the
// user's iPhone photos at d 1.6, proxy - full = +0.86 on average, sd 0.54, worst 1.1 after the offset.
// So the search runs on the mosaic (target raised by the offset) and the full photo is encoded
// once at the setting found; Fast/Balanced still verify that full result.
const PROXY = { gx: 4, gy: 4, tile: 384, bias: 0.9, minMP: 8 };

async function buildProxy(ctx) {
  const d = ctx.dims;
  if (!d || (d.w * d.h) / 1e6 < PROXY.minMP || ctx.opts.proxy === false || !(ctx.isJpeg || ctx.isHeic || ctx.rotated)) return null;
  let pnm = ctx.ppm;
  if (!pnm) {
    const r = await slotted(1, () => run('djpeg', ['-outfile', 'dec.pnm', ctx.inName], ctx.tmp));
    if (r.code !== 0) return null;
    pnm = 'dec.pnm';
  }
  const img = readPnm(await fsp.readFile(path.join(ctx.tmp, pnm)));
  if (pnm === 'dec.pnm') await fsp.rm(path.join(ctx.tmp, pnm), { force: true });
  const { w: W, h: H, c, data } = img, T = PROXY.tile;
  const gx = W >= H ? PROXY.gx : PROXY.gy, gy = W >= H ? PROXY.gy : PROXY.gx;
  if (W < gx * T || H < gy * T) return null;
  const mw = gx * T, mh = gy * T;
  const out = Buffer.allocUnsafe(mw * mh * c);
  for (let j = 0; j < gy; j++) {
    const y0 = Math.max(0, Math.min(H - T, Math.round(((j + 0.5) * H) / gy - T / 2)));
    for (let i = 0; i < gx; i++) {
      const x0 = Math.max(0, Math.min(W - T, Math.round(((i + 0.5) * W) / gx - T / 2)));
      for (let y = 0; y < T; y++) data.copy(out, ((j * T + y) * mw + i * T) * c, ((y0 + y) * W + x0) * c, ((y0 + y) * W + x0 + T) * c);
    }
  }
  const rgba = Buffer.allocUnsafe(mw * mh * 4);
  if (c === 1) for (let q = 0, o = 0; q < out.length; q++, o += 4) { rgba[o] = rgba[o + 1] = rgba[o + 2] = out[q]; rgba[o + 3] = 255; }
  else for (let q = 0, o = 0; q < out.length; q += 3, o += 4) { rgba[o] = out[q]; rgba[o + 1] = out[q + 1]; rgba[o + 2] = out[q + 2]; rgba[o + 3] = 255; }
  const iccSeg = (ctx.metaSegs || []).filter((x) => segIs(x, 0xe2, 'ICC_PROFILE'));
  const icc = iccSeg.length ? Buffer.concat(iccSeg.slice().sort((a, b) => a.buf[16] - b.buf[16]).map((x) => x.buf.subarray(18))) : null;
  await fsp.writeFile(path.join(ctx.tmp, 'px.png'), heic.encodePNG(mw, mh, rgba, false, icc, 0, c === 1));
  await fsp.writeFile(path.join(ctx.tmp, 'px.ppm'), Buffer.concat([Buffer.from(`${c === 1 ? 'P5' : 'P6'}\n${mw} ${mh}\n255\n`, 'ascii'), out]));
  const pctx = {
    ...ctx, inName: 'px.png', ppm: 'px.ppm', isJpeg: false, mpf: null, metaSegs: iccSeg, prefix: 'px_', bestSize: undefined,
    gates: { ...ctx.gates, target: ctx.gates.target + PROXY.bias }, scorer: new Scorer(ctx.tmp, 'px.png'),
  };
  pctx.scorer.refName = 'px.png';
  return pctx;
}

/** Encode the full photo once at setting k (no scoring). */
async function encodeFull(ctx, key, k, onStage, tag = '') {
  const enc = ENCODERS[key];
  if (enc.prepare) await enc.prepare(ctx);
  const out = `${key}_f${tag}${enc.ext}`;
  onStage(`${enc.label} ${enc.show(k)}`);
  const r = await slotted(1, () => enc.encode(ctx, k, out));
  if (r.code !== 0 || !fs.existsSync(path.join(ctx.tmp, out))) throw new Error(`${enc.label}: ${tail(r)}`);
  if (enc.family === 'jpg') await fsp.writeFile(path.join(ctx.tmp, out), finalizeJpeg(ctx, await fsp.readFile(path.join(ctx.tmp, out))));
  return {
    key, label: enc.label, ext: enc.ext, family: enc.family, file: out, size: (await fsp.stat(path.join(ctx.tmp, out))).size,
    score: null, setting: enc.show(k), k, belowTarget: false, probes: 1, unverified: true,
  };
}

/** Full-photo check of a crop-chosen candidate (one scorer call, with Butteraugli when the mode
 *  uses it). If it falls short, raise the setting by the measured gap and check again (twice max). */
async function verifyFull(ctx, c, onStage) {
  const enc = ENCODERS[c.key], g = ctx.gates, withBa = !!ctx.speed.butteraugli;
  for (let attempt = 0; attempt < 3; attempt++) {
    onStage(`Checking ${c.label} ${c.setting}`);
    const q = await scoreCandidate(ctx, enc, c.file, withBa);
    c.score = q.s2; c.grain = q.grain; if (withBa) { c.ba = q.ba; c.ba3 = q.ba3; }
    const baOk = !withBa || q.ba < 0 || q.ba <= g.baMax;
    if (q.s2 >= g.target && q.grain >= g.grainMin && baOk) {
      c.unverified = false;
      // Passed by a wide margin: the crops were too careful for this photo. One step down,
      // aimed just above the target; keep it only if it also passes everything.
      const over = q.s2 - (g.target + ctx.speed.tol / 2);
      if (attempt === 0 && q.s2 - g.target > ctx.speed.tol && q.grain >= g.grainMin + 0.03) {
        const kd = enc.int ? Math.round(c.k - Math.max(1, over / enc.slope)) : +(c.k - over / enc.slope).toFixed(3);
        if (kd !== c.k && kd >= enc.range[0]) {
          try {
            const n = await encodeFull(ctx, c.key, kd, onStage, 'd');
            onStage(`Checking ${c.label} ${n.setting}`);
            const q2 = await scoreCandidate(ctx, enc, n.file, withBa);
            if (q2.s2 >= g.target && q2.grain >= g.grainMin && (!withBa || q2.ba < 0 || q2.ba <= g.baMax) && n.size < c.size) {
              Object.assign(c, { file: n.file, size: n.size, k: kd, setting: n.setting, score: q2.s2, grain: q2.grain, probes: c.probes + 1 });
              if (withBa) { c.ba = q2.ba; c.ba3 = q2.ba3; }
            }
          } catch (e) { /* keep the checked result */ }
        }
      }
      return true;
    }
    if (attempt === 2) return false;
    const gap = Math.max(0.6, g.target + 0.6 - q.s2) + (q.grain < g.grainMin || !baOk ? 1.5 : 0);
    const k2 = Math.min(enc.range[1], enc.int ? Math.round(c.k + Math.max(1, gap / enc.slope)) : +(c.k + gap / enc.slope).toFixed(3));
    if (k2 === c.k) return false;
    const n = await encodeFull(ctx, c.key, k2, onStage, `${attempt + 1}`);
    Object.assign(c, { file: n.file, size: n.size, k: k2, setting: n.setting, probes: c.probes + 1 });
  }
  return false;
}

/** Secant search on the quality knob: smallest output meeting the SSIMULACRA2 target
 *  and the grain-retention floor, with early termination. */
async function searchEncoder(ctx, key, onStage, maxProbes, startK = null) {
  const enc = ENCODERS[key];
  const g = ctx.gates, sp = ctx.speed;
  if (enc.prepare) await enc.prepare(ctx);
  let n = 0;
  const probes = [];
  const clamp = (k) => Math.min(enc.range[1], Math.max(enc.range[0], enc.int ? Math.round(k) : +k.toFixed(3)));
  const tryK = async (k) => {
    const out = `${ctx.prefix || ''}${key}_${n++}${enc.ext}`;
    onStage(`${enc.label} ${enc.show(k)}${ctx.prefix ? ' (crops)' : ''}`);
    const r = await slotted(1, () => enc.encode(ctx, k, out));
    if (r.code !== 0 || !fs.existsSync(path.join(ctx.tmp, out))) throw new Error(`${enc.label}: ${tail(r)}`);
    if (enc.family === 'jpg') {
      const op = path.join(ctx.tmp, out);
      await fsp.writeFile(op, finalizeJpeg(ctx, await fsp.readFile(op)));
    }
    const q = await scoreCandidate(ctx, enc, out);
    const size = (await fsp.stat(path.join(ctx.tmp, out))).size;
    const pass = q.s2 >= g.target && q.grain >= g.grainMin;
    const p = { k, file: out, size, pass, ...q };
    probes.push(p);
    return p;
  };
  const aim = g.target + sp.tol / 2;
  let k = clamp(startK != null ? startK : enc.predict(g.target));
  for (let i = 0; i < maxProbes; i++) {
    if (probes.some((p) => Math.abs(p.k - k) < enc.step * 0.5)) break;
    const p = await tryK(k);
    const best = probes.filter((x) => x.pass).sort((a, b) => a.size - b.size)[0];
    if (best) ctx.bestSize = Math.min(ctx.bestSize || Infinity, best.size);
    // Early termination: passing and within tolerance of the target.
    if (best && best.s2 - g.target <= sp.tol && best.grain >= g.grainMin) break;
    // A failing probe that is already larger than the best result so far can't win.
    if (!p.pass && ctx.bestSize && p.size >= ctx.bestSize && key !== ctx.primary) break;
    // Bracket: highest failing k (lo) and lowest passing k (hi).
    const fails = probes.filter((x) => !x.pass), passes = probes.filter((x) => x.pass);
    const lo = fails.length ? Math.max(...fails.map((x) => x.k)) : null;
    const hi = passes.length ? Math.min(...passes.map((x) => x.k)) : null;
    let next;
    const s2pts = probes.filter((x) => x.s2 > -50).sort((a, b) => a.k - b.k);
    if (s2pts.length >= 2) {
      // Secant on the two probes closest to the aim score.
      const two = s2pts.slice().sort((a, b) => Math.abs(a.s2 - aim) - Math.abs(b.s2 - aim)).slice(0, 2);
      const slope = (two[1].s2 - two[0].s2) / (two[1].k - two[0].k || 1e-9);
      next = slope > 0.01 ? two[0].k + (aim - two[0].s2) / slope : null;
    }
    if (next == null || !isFinite(next)) next = p.k + (aim - p.s2) / enc.slope;
    // Grain failure with a passing score: need more quality than the score suggests.
    if (p.s2 >= g.target && p.grain < g.grainMin) next = Math.max(next, p.k + enc.step * 4 * (enc.int ? 1 : 3));
    // Stay strictly inside the bracket.
    if (lo != null && next <= lo) next = hi != null ? (lo + hi) / 2 : lo + enc.step * (enc.int ? 1 : 3);
    if (hi != null && next >= hi) next = lo != null ? (lo + hi) / 2 : hi - enc.step * (enc.int ? 1 : 3);
    k = clamp(next);
    if (lo != null && hi != null && hi - lo <= enc.step * 1.5) break;
  }
  const passes = probes.filter((x) => x.pass).sort((a, b) => a.size - b.size);
  const best = passes[0] || probes.slice().sort((a, b) => b.s2 - a.s2)[0];
  return {
    key, label: enc.label, ext: enc.ext, family: enc.family, file: best.file, size: best.size,
    score: best.s2, grain: best.grain, setting: enc.show(best.k), k: best.k, belowTarget: !best.pass, probes: probes.length,
  };
}

function pickWinner(candidates, opts) {
  const passing = candidates.filter((c) => !c.belowTarget && !c.rejected);
  const pool = (passing.length ? passing : candidates.filter((c) => !c.rejected)).slice().sort((a, b) => a.size - b.size);
  let winner = pool[0] || null;
  if (winner) {
    // Prefer the most compatible format unless a newer one saves >= compatMargin %.
    const margin = 1 - opts.compatMargin / 100;
    const smallest = winner;
    for (const c of pool) {
      if (COMPAT_RANK[c.family] < COMPAT_RANK[winner.family] && smallest.size > c.size * margin) winner = c;
    }
  }
  return winner;
}

const JPEGTRAN_ORIENT = {
  2: ['-flip', 'horizontal'],
  3: ['-rotate', '180'],
  4: ['-flip', 'vertical'],
  5: ['-transpose'],
  6: ['-rotate', '90'],
  7: ['-transverse'],
  8: ['-rotate', '270'],
};
let jpegtranHasRevert = true; // MozJPEG jpegtran needs -revert to skip slow progressive crushing on temp files

/** Copy the source into a fresh temp folder and run every allowed encoder. */
async function buildCandidates(file, opts, onStage) {
  const src = file.path;
  const head = await fsp.readFile(src);
  // Real format from the file's first bytes (a PNG named .jpg, a JPEG named .png, ...).
  const kind = sniff(head);
  if (!kind) throw new Error(head.length ? 'Not a supported image (unknown or damaged file)' : 'Empty file');
  // "isHeic" = any input that is decoded and converted (HEIC, WebP, TIFF): never re-saved in its own format.
  const isHeic = kind === 'heic' || kind === 'webp' || kind === 'tiff', isJpeg = kind === 'jpeg';
  const rawExt = path.extname(src), lowExt = rawExt.toLowerCase();
  const ext = isJpeg ? (/^\.(jpe?g|jfif)$/.test(lowExt) ? rawExt : '.jpg')
    : kind === 'heic' ? (HEIC_EXT.has(lowExt) ? rawExt : '.heic')
    : kind === 'webp' ? (WEBP_EXT.has(lowExt) ? rawExt : '.webp')
    : kind === 'tiff' ? (TIFF_EXT.has(lowExt) ? rawExt : '.tif')
    : (lowExt === '.png' ? rawExt : '.png');
  const tmp = await mkWorkDir();
  try { return await buildCandidatesIn(file, opts, onStage, { src, head, isHeic, isJpeg, ext, tmp, kind }); }
  catch (e) { await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); throw e; } // never leave temp files behind
}

async function buildCandidatesIn(file, opts, onStage, { src, head, isHeic, isJpeg, ext, tmp, kind }) {
  const pol = metaPolicy(opts);
  const note = (t) => { (ctx.notes = ctx.notes || []).push(t); };
  const ctx = { tmp, inName: 'in' + (isJpeg ? '.jpg' : '.png'), isJpeg, wasJpeg: isJpeg, isHeic, opts };
  ctx.gates = qualityGates(opts);
  ctx.speed = SPEED[opts.speed] || SPEED.balanced;
  if (isJpeg) {
    // Refuse damaged JPEGs instead of re-encoding the decoder's grey fill into a new file.
    if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) throw new Error('Not a valid JPEG file');
    ctx.metaSegs = metaSegmentsFromJpeg(head) || [];
    const needGraphic = opts.detectGraphics !== false && !exifMake(ctx.metaSegs);
    // Full read of the compressed data (1/8 scale, or 1/4 PNM when an EXIF-less JPEG also needs
    // the screenshot/graphic check, merging two djpeg passes into one): damaged data would be
    // re-encoded as the decoder's guess - keep the original instead.
    await fsp.writeFile(path.join(tmp, ctx.inName), head); // the work copy; nothing else is written for this check
    ctx.copied = true;
    const chkArgs = needGraphic ? ['-scale', '1/4', '-pnm', '-outfile', 'g.pnm', ctx.inName] : ['-scale', '1/8', '-outfile', NULDEV, ctx.inName];
    onStage('Checking file');
    const chk = await slotted(1, () => run('djpeg', chkArgs, tmp));
    const state = jpegCheckResult(chk);
    if (state === 'truncated') throw new Error('JPEG is truncated or damaged (no end marker) - skipped to avoid saving a broken image');
    if (state === 'damaged') throw new Error('JPEG data is damaged - original left untouched (re-saving would bake in the damage)');
    ctx.quirk = state === 'quirk'; // readable, but written in a non-standard way: decode with the reference decoder
    if (needGraphic && fs.existsSync(path.join(tmp, 'g.pnm'))) ctx.graphicPnm = 'g.pnm';
    if (jpegComponents(head) === 4) {
      const e = new Error('CMYK JPEG (print file) - converting to RGB would change its colours; only a lossless repack is attempted');
      e.keepLossless = true; throw e;
    }
  }
  if (isHeic) {
    onStage(kind === 'webp' ? 'Decoding WebP' : kind === 'tiff' ? 'Decoding TIFF' : 'Decoding HEIC');
    let raw = kind === 'webp' ? await decodeWebp(head, tmp) : kind === 'tiff' ? await decodeTiff(head) : await heic.heicDecode(head);
    if (raw.pages > 1) note(`TIFF with ${raw.pages} pages - only the largest picture was converted`);
    let segs = [raw.exifTiff ? exifSegOf(raw.exifTiff) : null, raw.xmp ? xmpSegOf(raw.xmp) : null, ...(raw.icc ? iccSegments(raw.icc) : [])].filter(Boolean);
    let exifTooBig = !!(raw.exifTiff && !segs.some((x) => segIs(x, 0xe1, 'Exif\0')));
    ctx.hadMake = !!exifMake(segs);
    if (pol !== 'all') {
      const r = applyMetaPolicy(segs, pol);
      if (r.changed || (pol === 'none' && exifTooBig)) { segs = r.segs; ctx.metaStripped = true; if (pol === 'none') exifTooBig = false; }
    }
    const rz = resizeTarget(raw.width, raw.height, opts.resize);
    if (rz) {
      onStage('Resizing');
      if (raw.hasAlpha) raw = { ...raw, rgba: await resample(raw.rgba, raw.width, raw.height, 4, rz.w, rz.h), width: rz.w, height: rz.h };
      else {
        const n = raw.width * raw.height, rgb = Buffer.allocUnsafe(n * 3);
        for (let i = 0, j = 0; i < n * 4; i += 4, j += 3) { rgb[j] = raw.rgba[i]; rgb[j + 1] = raw.rgba[i + 1]; rgb[j + 2] = raw.rgba[i + 2]; }
        const small = await resample(rgb, raw.width, raw.height, 3, rz.w, rz.h), m = rz.w * rz.h, rgba = Buffer.allocUnsafe(m * 4);
        for (let i = 0, j = 0; j < m * 3; i += 4, j += 3) { rgba[i] = small[j]; rgba[i + 1] = small[j + 1]; rgba[i + 2] = small[j + 2]; rgba[i + 3] = 255; }
        raw = { ...raw, rgba, width: rz.w, height: rz.h };
      }
      ctx.resized = true; segs = exifSetDims(segs, rz.w, rz.h);
    }
    if (kind !== 'heic') segs = exifSetDims(segs, raw.width, raw.height); // TIFF/WebP camera data may describe another size
    const exifNow = segs.find((x) => segIs(x, 0xe1, 'Exif\0')), xmpNow = segs.find((x) => segIs(x, 0xe1, 'http://ns.adobe.com/xap/1.0/\0'));
    const h = heic.rasterToInput({ ...raw, exifTiff: exifNow ? exifNow.buf.subarray(10) : (exifTooBig ? raw.exifTiff : null), xmp: xmpNow ? xmpNow.buf.subarray(33) : null });
    await fsp.writeFile(path.join(tmp, ctx.inName), h.png);
    await fsp.writeFile(path.join(tmp, 'src.ppm'), h.ppm);
    ctx.metaSegs = segs;
    if (h.exifTiff) {
      await fsp.writeFile(path.join(tmp, 'exif.bin'), Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), h.exifTiff]));
      ctx.exifFile = 'exif.bin';
    }
    head = h.png;
    ctx.dims = { w: h.width, h: h.height };
  } else {
    if (!ctx.copied) await fsp.copyFile(src, path.join(tmp, ctx.inName));
    if (!isJpeg) ctx.metaSegs = pngMetaSegments(head);
    if (isJpeg) ctx.mpf = extractMpf(head); // HDR gain map / secondary images, if intact
    if (isJpeg) {
      ctx.trailer = jpegTrailer(head, ctx.mpf);
      if (ctx.trailer) (ctx.notes = ctx.notes || []).push('Extra data stored after the image (motion photo, camera extras) kept unchanged');
    }
    if (ctx.mpf && ctx.mpf.invalid) (ctx.notes = ctx.notes || []).push('The HDR layer (gain map) in this file was already damaged or cut off - not carried over');
    ctx.dims = imageDims(head);
    ctx.src444 = isJpeg && jpegSampling(head) === '444';
    const o0 = isJpeg ? jpegOrientation(head) : 1;
    ctx.hadMake = !!exifMake(ctx.metaSegs);
    if (pol !== 'all') {
      const r = applyMetaPolicy(ctx.metaSegs, pol);
      const extras = isJpeg && pol === 'none' && ((ctx.mpf && !ctx.mpf.invalid) || ctx.trailer);
      if (r.changed || extras) {
        ctx.metaSegs = r.segs; ctx.metaStripped = true;
        if (pol === 'none' && ctx.mpf) ctx.mpf = null; // an HDR layer needs the metadata that describes it
        if (ctx.trailer) { ctx.trailer = null; ctx.notes = (ctx.notes || []).filter((x) => !/^Extra data stored after the image/.test(x)); note('Extra data stored after the image (motion photo, camera extras) removed with the metadata'); }
        // a photo that stays sideways still needs its orientation
        if (pol === 'none' && isJpeg && o0 > 1 && opts.autoRotate === false) ctx.metaSegs = [exifSegOf(minimalExifTiff(o0)), ...ctx.metaSegs];
        // the work copy must not carry what was removed (WebP/AVIF/JPEG XL encoders read it from there)
        if (isJpeg) await fsp.writeFile(path.join(tmp, ctx.inName), rewriteJpegMeta(head, ctx.metaSegs));
      }
    }
    if (!isJpeg && opts.resize && resizeTarget(ctx.dims ? ctx.dims.w : 0, ctx.dims ? ctx.dims.h : 0, opts.resize)) note('Resize is not applied to PNG files');
    // Auto-rotate: make the pixels upright and set EXIF orientation to 1, so every viewer
    // shows the photo correctly. Skipped when an intact HDR gain map would end up misaligned.
    const o = o0;
    const hasGain = !!(ctx.mpf && !ctx.mpf.invalid);
    const wantRotate = o > 1 && o <= 8 && opts.autoRotate !== false;
    // Resize target for the picture as it is displayed (a sideways photo has width and height swapped).
    const shown = ctx.dims ? (o >= 5 && o <= 8 ? { w: ctx.dims.h, h: ctx.dims.w } : ctx.dims) : null;
    const rz0 = isJpeg && shown ? resizeTarget(shown.w, shown.h, opts.resize) : null;
    if (wantRotate || rz0) {
      onStage(wantRotate ? 'Rotating upright' : 'Resizing');
      // Photos with an HDR gain map: rotate the gain map too, or leave everything as it was.
      const scale = rz0 && shown ? rz0.w / shown.w : 1;
      let rotSec = wantRotate && hasGain ? await rotateSecondaries(ctx.mpf, o, tmp, scale).catch(() => null) : null;
      const doRotate = wantRotate && (!hasGain || !!rotSec);
      if (!rotSec && rz0 && hasGain) rotSec = await rotateSecondaries(ctx.mpf, 1, tmp, scale).catch(() => null); // resize only
      if (doRotate || rz0) {
        let rotatedFast = false;
        const app14 = isJpeg ? extractApp14(head) : [];
        // Fast path: lossless DCT-domain rotation via jpegtran -perfect (avoids full decode + 72 MB PNG encode).
        if (doRotate && !rz0 && isJpeg && !ctx.quirk && !jpegNeedsDecode(head) && JPEGTRAN_ORIENT[o]) {
          const rotPath = path.join(tmp, 'rot.jpg');
          const runJt = (withRev) => slotted(1, () => run('jpegtran', [...(withRev ? ['-revert'] : []), '-perfect', '-copy', 'icc', ...JPEGTRAN_ORIENT[o], '-outfile', 'rot.jpg', ctx.inName], tmp));
          let jr = await runJt(jpegtranHasRevert);
          if (jr.code !== 0 && jpegtranHasRevert && /revert|usage/i.test(jr.err)) {
            jpegtranHasRevert = false;
            jr = await runJt(false);
          }
          if (jr.code === 0 && fs.existsSync(rotPath)) {
            try {
              const fd = await fsp.open(rotPath, 'r');
              let rotHead;
              try { const b = Buffer.alloc(65536); const { bytesRead } = await fd.read(b, 0, b.length, 0); rotHead = b.subarray(0, bytesRead); }
              finally { await fd.close(); }
              const rd = imageDims(rotHead);
              const expW = ctx.dims ? (o >= 5 ? ctx.dims.h : ctx.dims.w) : null;
              const expH = ctx.dims ? (o >= 5 ? ctx.dims.w : ctx.dims.h) : null;
              if (rd && (!ctx.dims || (rd.w === expW && rd.h === expH))) {
                ctx.inName = 'rot.jpg'; ctx.rotated = o; ctx.dims = rd;
                ctx.metaSegs = exifUpright(ctx.metaSegs, o);
                if (rotSec) { ctx.mpf.secondaries = rotSec; ctx.metaSegs = fixContainerLengths(ctx.metaSegs, rotSec); }
                const needNonJpgMeta = !!(opts.formats && (opts.formats.webp || opts.formats.avif || opts.formats.jxl));
                if (app14.length || needNonJpgMeta) {
                  let rotBuf = await fsp.readFile(rotPath);
                  if (app14.length) rotBuf = spliceApp14(rotBuf, app14);
                  if (needNonJpgMeta && ctx.metaSegs.length) rotBuf = transplantJpegMetadata(ctx.metaSegs, rotBuf);
                  await fsp.writeFile(rotPath, rotBuf);
                }
                rotatedFast = true;
              }
            } catch {}
          }
          if (!rotatedFast) await fsp.rm(rotPath, { force: true }).catch(() => {});
        }
        if (!rotatedFast) {
          const d = await slotted(1, () => run('djpeg', ['-outfile', 'raw.pnm', ctx.inName], tmp));
          if ((d.code === 0 || jpegCheckResult(d) === 'quirk') && fs.existsSync(path.join(tmp, 'raw.pnm'))) {
            try {
              let up = readPnm(await fsp.readFile(path.join(tmp, 'raw.pnm')));
              if (doRotate) up = orientRaw(up, o);
              const iccSeg = (ctx.metaSegs || []).filter((x) => segIs(x, 0xe2, 'ICC_PROFILE'));
              const icc = iccSeg.length ? Buffer.concat(iccSeg.slice().sort((a, b) => a.buf[16] - b.buf[16]).map((x) => x.buf.subarray(18))) : null;
              if (doRotate) ctx.metaSegs = exifUpright(ctx.metaSegs, o);
              if (rotSec) { ctx.mpf.secondaries = rotSec; ctx.metaSegs = fixContainerLengths(ctx.metaSegs, rotSec); }
              if (rz0) {
                // stored size of the target: swapped back when the photo stays sideways
                const tw = !doRotate && o >= 5 && o <= 8 ? rz0.h : rz0.w, th = !doRotate && o >= 5 && o <= 8 ? rz0.w : rz0.h;
                onStage('Resizing');
                up = { w: tw, h: th, c: up.c, data: await resample(up.data, up.w, up.h, up.c, tw, th) };
                ctx.resized = true; ctx.metaSegs = exifSetDims(ctx.metaSegs, tw, th);
              }
              const pmeta = extractPngMeta(ctx.metaSegs);
              await fsp.writeFile(path.join(tmp, 'in.png'), heic.encodePNGraw(up.w, up.h, up.c, up.data, icc, 0, pmeta));
              if (pmeta && pmeta.exifTiff) {
                await fsp.writeFile(path.join(tmp, 'exif.bin'), Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), pmeta.exifTiff]));
                ctx.exifFile = 'exif.bin';
              }
              // MozJPEG and the crop check read a PPM; Instant (Jpegli only) does not need it.
              const needPpm = !ctx.speed.oneShot || opts.instantCheck === true;
              if (needPpm) await fsp.writeFile(path.join(tmp, 'src.ppm'), Buffer.concat([Buffer.from(`${up.c === 1 ? 'P5' : 'P6'}\n${up.w} ${up.h}\n255\n`, 'ascii'), up.data]));
              await fsp.rm(path.join(tmp, 'raw.pnm'), { force: true });
              ctx.inName = 'in.png'; ctx.isJpeg = false; ctx.ppm = needPpm ? 'src.ppm' : null; if (doRotate) ctx.rotated = o; ctx.dims = { w: up.w, h: up.h };
            } catch (e) { if (rz0) throw new Error('Resize failed: ' + String((e && e.message) || e)); /* else unsupported (e.g. CMYK): keep the orientation tag */ }
          }
        }
      }
    }
  }
  if (ctx.isJpeg && (jpegNeedsDecode(head) || ctx.quirk)) {
    const d = await slotted(1, () => run('djpeg', ['-outfile', 'dec.pnm', ctx.inName], tmp));
    if (d.code !== 0 && jpegCheckResult(d) !== 'quirk') throw new Error('Could not decode this JPEG variant');
    const raw = readPnm(await fsp.readFile(path.join(tmp, 'dec.pnm')));
    const iccSeg = (ctx.metaSegs || []).filter((x) => segIs(x, 0xe2, 'ICC_PROFILE'));
    const icc = iccSeg.length ? Buffer.concat(iccSeg.slice().sort((a, b) => a.buf[16] - b.buf[16]).map((x) => x.buf.subarray(18))) : null;
    const pmeta = extractPngMeta(ctx.metaSegs);
    await fsp.writeFile(path.join(tmp, 'in.png'), heic.encodePNGraw(raw.w, raw.h, raw.c, raw.data, icc, 0, pmeta));
    if (pmeta && pmeta.exifTiff && !ctx.exifFile) {
      await fsp.writeFile(path.join(tmp, 'exif.bin'), Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), pmeta.exifTiff]));
      ctx.exifFile = 'exif.bin';
    }
    await fsp.rename(path.join(tmp, 'dec.pnm'), path.join(tmp, 'src.ppm'));
    ctx.inName = 'in.png'; ctx.isJpeg = false; ctx.ppm = 'src.ppm';
  }
  // Quality metrics can't judge tiny images (thin strips, icons): use the fixed standard setting.
  if (ctx.dims && Math.min(ctx.dims.w, ctx.dims.h) < 64 && !ctx.speed.oneShot) ctx.speed = { ...SPEED.instant };
  const alpha = !isJpeg && pngHasAlpha(head);
  // PNG with an embedded colour profile: Chromium's decode may colour-convert, so skip MozJPEG.
  const mozOk = isJpeg || isHeic || !pngHasIcc(head);
  const fmts = opts.formats;
  const candidates = [];
  const errors = [];
  const errors0 = errors;
  if (ctx.metaStripped) note(pol === 'none' ? 'Metadata removed (colour profile kept)' : (!isJpeg && !isHeic ? 'Location found - all metadata removed from this PNG (it cannot be removed on its own there)' : 'Location data removed'));
  if (ctx.resized && ctx.dims) note(`Resized to ${ctx.dims.w} x ${ctx.dims.h}`);
  ctx.scorer = new Scorer(tmp, ctx.inName);
  ctx.scorer.refName = ctx.inName;
  let pctx = null;
  // Screenshots and graphics: stricter quality (High preset) and full colour detail for text.
  if (opts.detectGraphics !== false && await looksLikeGraphic(ctx).catch(() => false)) {
    ctx.graphic = true;
    ctx.gates = qualityGates({ ...opts, target: Math.max(opts.target, 88) });
    ctx.opts = { ...ctx.opts, chroma444: true };
    errors0.push('Screenshot or graphic detected - stricter quality and full colour detail used');
  }
  try {
    for (const [key, L] of Object.entries(LOSSLESS)) {
      if (isHeic) break; // a lossless copy of a decoded HEIC is always far larger
      const allowed = key === 'png' ? !isJpeg : (key === 'jxl' ? fmts.jxl : fmts.webp);
      if (!allowed) continue;
      if (isJpeg ? !L.forJpeg : !L.forPng) continue;
      if (opts.mode === 'smart' && (opts.speed === 'fast' || opts.speed === 'instant') && key !== 'png') continue;
      onStage(L.label);
      const out = `ll_${key}${L.ext}`;
      const r = await slotted(1, () => L.encode(ctx, out));
      if (r.code === 0 && fs.existsSync(path.join(tmp, out))) {
        candidates.push({
          key: 'll_' + key, label: L.label, ext: L.ext, family: L.family, file: out,
          size: (await fsp.stat(path.join(tmp, out))).size, score: 100, setting: 'lossless', lossless: true,
        });
      } else errors.push(`${L.label}: ${tail(r)}`);
    }

    const lossyAllowed = opts.mode === 'smart' && (isJpeg || isHeic || opts.pngLossy);
    if (lossyAllowed) {
      let keys = Object.keys(ENCODERS).filter((k) => fmts[k] && (!alpha || ENCODERS[k].alpha));
      if (!mozOk && keys.includes('mozjpeg')) { errors.push('MozJPEG: skipped (PNG has a colour profile)'); keys = keys.filter((k) => k !== 'mozjpeg'); }
      ctx.primary = keys.includes('jpegli') ? 'jpegli' : keys[0];
      // Crop mosaic only when one of the two opt-in features asks for it (both are off by default).
      const wantProxy = (ctx.speed.oneShot && opts.instantCheck === true) || (!ctx.speed.oneShot && opts.cropSearch === true && opts.speed !== 'max');
      pctx = wantProxy ? await buildProxy(ctx).catch(() => null) : null;
      if (pctx) { pctx.primary = ctx.primary; pctx.speed = ctx.speed; }
      if (opts.speed === 'fast' || opts.speed === 'instant') keys = keys.filter((k) => k === ctx.primary);
      if (ctx.speed.oneShot && ctx.primary) {
        // JPEGmini-style: a single encode, no quality checks.
        const enc = ENCODERS[ctx.primary];
        if (enc.prepare) await enc.prepare(ctx);
        let k = enc.predict(ctx.gates.target);
        // Safety check: try the standard setting on a mosaic of crops first; if this photo needs
        // more quality (grain, night shots), step the setting until the crops pass.
        if (pctx && opts.instantCheck === true) {
          try {
            pctx.speed = { ...ctx.speed, tol: 1.0 };
            const pr = await searchEncoder(pctx, ctx.primary, onStage, 3);
            // Only ever raise quality, and at most to the High preset's setting.
            const cap = enc.predict(Math.min(95, ctx.gates.target + 5));
            if (pr.k > k) { k = Math.min(pr.k, cap); ctx.adjusted = true; }
          } catch (e) { /* check not possible: use the standard setting */ }
        }
        const out = `${ctx.primary}_0${enc.ext}`;
        onStage(`${enc.label} ${enc.show(k)}`);
        const r = await slotted(1, () => enc.encode(ctx, k, out));
        if (r.code !== 0 || !fs.existsSync(path.join(tmp, out))) throw new Error(`${enc.label}: ${tail(r)}`);
        if (enc.family === 'jpg') await fsp.writeFile(path.join(tmp, out), finalizeJpeg(ctx, await fsp.readFile(path.join(tmp, out))));
        candidates.push({
          key: ctx.primary, label: enc.label, ext: enc.ext, family: enc.family, file: out,
          size: (await fsp.stat(path.join(tmp, out))).size, score: null, setting: enc.show(k) + (ctx.adjusted ? ' (raised for this photo)' : ''), k, belowTarget: false, probes: 1,
        });
        keys = [];
      }
      // Primary encoder first (sets the size to beat), the rest in parallel after it.
      const useProxy = pctx && opts.speed !== 'max' && opts.cropSearch === true; // measured: ~20-25 % faster, 1-2 % larger files - off by default
      const runKey = async (k) => {
        try {
          const n = k === ctx.primary ? ctx.speed.probes : ctx.speed.probesOther || ctx.speed.probes;
          if (useProxy) {
            // Crops choose the setting; the full photo is encoded once, unscored. Only the
            // winner gets a full-size check below (verifyFull), so the slow scorer runs ~once.
            try {
              const pr = await searchEncoder(pctx, k, onStage, n);
              if (!pr.belowTarget) { candidates.push(await encodeFull(ctx, k, pr.k, onStage)); return; }
            } catch (e) { /* fall through to the full search */ }
          }
          candidates.push(await searchEncoder(ctx, k, onStage, n));
        } catch (e) { errors.push(String(e.message || e)); }
      };
      if (ctx.primary && keys.includes(ctx.primary)) await runKey(ctx.primary);
      await Promise.all(keys.filter((k) => k !== ctx.primary).map(runKey));
    }
    candidates.sort((a, b) => a.size - b.size);
    let winner = pickWinner(candidates, opts);
    // Crop-based candidates: check the pick on the full photo; fix it up or fall back if it misses.
    for (let guard = 0; winner && winner.unverified && guard < candidates.length + 2; guard++) {
      const ok = await verifyFull(ctx, winner, onStage);
      if (!ok) {
        winner.rejected = true;
        errors.push(`${winner.label}: crop estimate missed on the full photo - searched again`);
        try { const c = await searchEncoder(ctx, winner.key, onStage, ctx.speed.probes); candidates.push(c); } catch (e) { errors.push(String(e.message || e)); }
      }
      // If the check raised its size, another encoder may now be smaller: re-pick (and check that one).
      winner = pickWinner(candidates.filter((c) => !c.rejected), opts);
    }

    // Final validation of the pick with Butteraugli (the slow metric runs once per image).
    if (winner && !winner.lossless && ctx.speed.butteraugli && winner.ba == null) {
      for (let attempt = 0; attempt < 3 && winner; attempt++) {
        if (winner.lossless || winner.ba != null) break;
        onStage(`Validating ${winner.label}`);
        const enc = ENCODERS[winner.key];
        if (!enc) break;
        let q;
        try { q = await scoreCandidate(ctx, enc, winner.file, true); } catch { break; }
        winner.ba = q.ba; winner.ba3 = q.ba3;
        if (q.ba < 0 || q.ba <= ctx.gates.baMax) break;
        winner.rejected = true;
        errors.push(`${winner.label} ${winner.setting}: Butteraugli ${q.ba.toFixed(2)} > ${ctx.gates.baMax} - rejected`);
        const rejectedThis = winner;
        // Next best candidate, or step this encoder up one notch.
        winner = pickWinner(candidates, opts);
        if (!winner || winner.rejected) {
          if (attempt >= 2) { winner = null; break; }
          const e2 = ENCODERS[rejectedThis.key];
          if (!e2) { winner = null; break; }
          const rawK2 = Math.min(e2.range[1], rejectedThis.k + (e2.int ? 3 : 0.25 * Math.abs(rejectedThis.k)));
          const k2 = e2.int ? Math.round(rawK2) : +rawK2.toFixed(3);
          if (k2 === rejectedThis.k) { winner = null; break; }
          const out = `${rejectedThis.key}_v${attempt}${e2.ext}`;
          const r = await slotted(1, () => e2.encode(ctx, k2, out));
          if (r.code !== 0 || !fs.existsSync(path.join(tmp, out))) { winner = null; break; }
          if (e2.family === 'jpg') await fsp.writeFile(path.join(tmp, out), finalizeJpeg(ctx, await fsp.readFile(path.join(tmp, out))));
          const q2 = await scoreCandidate(ctx, e2, out);
          const pass2 = q2.s2 >= ctx.gates.target && q2.grain >= ctx.gates.grainMin;
          const c2 = {
            key: rejectedThis.key, label: e2.label, ext: e2.ext, family: e2.family, file: out, size: (await fsp.stat(path.join(tmp, out))).size,
            score: q2.s2, grain: q2.grain, setting: e2.show(k2), k: k2, belowTarget: !pass2, probes: 1,
          };
          candidates.push(c2); winner = c2;
        }
      }
    }
    candidates.sort((a, b) => a.size - b.size);
    if (ctx.notes) errors.push(...ctx.notes);
    return { ctx, tmp, ext, candidates: candidates.filter((c) => !c.rejected), errors, winner };
  } finally {
    await ctx.scorer.close();
    if (pctx) await pctx.scorer.close();
  }
}

const summarize = (cands) => cands.map((c) => ({
  key: c.key, label: c.label, size: c.size, score: c.score, grain: c.grain, ba: c.ba,
  setting: c.setting, ext: c.ext, belowTarget: !!c.belowTarget, lossless: !!c.lossless, probes: c.probes,
}));

/** Lossless repack of a JPEG: same decoded pixels, smaller file (optimized Huffman tables,
 *  progressive scans). Metadata and HDR gain map are carried over as in the lossy path.
 *  Returns the file name inside tmp, or null if not possible or not proven identical. */
async function losslessRepack(src, tmp, opts) {
  try {
    const buf = await fsp.readFile(src);
    if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    const app14 = extractApp14(buf);
    await fsp.writeFile(path.join(tmp, 'll_in.jpg'), buf);
    const a = ['-copy', 'none', '-optimize', ...(opts.progressive === false ? [] : ['-progressive']), '-outfile', 'll_core.jpg', 'll_in.jpg'];
    const r = await slotted(1, () => run('jpegtran', a, tmp));
    if (r.code !== 0 || !fs.existsSync(path.join(tmp, 'll_core.jpg'))) return null;
    let coreBuf = await fsp.readFile(path.join(tmp, 'll_core.jpg'));
    if (app14.length) {
      // Preserve Adobe APP14 color-transform marker (essential for YCCK/CMYK and Adobe RGB JPEGs).
      coreBuf = spliceApp14(coreBuf, app14);
      await fsp.writeFile(path.join(tmp, 'll_core.jpg'), coreBuf);
    }
    // Proof: both files must decode to exactly the same pixels.
    const d1 = await slotted(1, () => run('djpeg', ['-outfile', 'll_a.pnm', 'll_in.jpg'], tmp));
    const d2 = await slotted(1, () => run('djpeg', ['-outfile', 'll_b.pnm', 'll_core.jpg'], tmp));
    if (d1.code !== 0 || d2.code !== 0) return null;
    const [h1, h2] = await Promise.all([sha256File(path.join(tmp, 'll_a.pnm')), sha256File(path.join(tmp, 'll_b.pnm'))]);
    await fsp.rm(path.join(tmp, 'll_a.pnm'), { force: true }); await fsp.rm(path.join(tmp, 'll_b.pnm'), { force: true });
    if (h1 !== h2) return null;
    let mpf0 = extractMpf(buf), trailer = jpegTrailer(buf, mpf0), segs = metaSegmentsFromJpeg(buf) || [], stripped = false;
    const pol = metaPolicy(opts);
    if (pol !== 'all') {
      const r = applyMetaPolicy(segs, pol);
      if (r.changed || (pol === 'none' && ((mpf0 && !mpf0.invalid) || trailer))) {
        segs = r.segs; stripped = true; trailer = null;
        if (pol === 'none') { mpf0 = null; const o = jpegOrientation(buf); if (o > 1 && o <= 8) segs = [exifSegOf(minimalExifTiff(o)), ...segs]; }
      }
    }
    const out = finalizeJpeg({ metaSegs: segs, mpf: mpf0, trailer, gates: { target: 'lossless' } }, coreBuf);
    await fsp.writeFile(path.join(tmp, 'll.jpg'), out);
    return { file: 'll.jpg', size: out.length, dims: imageDims(buf), stripped };
  } catch { return null; }
}

const LOSSLESS_WIN = { key: 'lossless', label: 'Lossless repack', score: 100, setting: 'pixels identical', ext: '.jpg', belowTarget: false };

module.exports = {
  SPEED,
  ENCODERS,
  LOSSLESS,
  COMPAT_RANK,
  PROXY,
  LOSSLESS_WIN,
  qualityGates,
  Scorer,
  jpegliProgLevel,
  writePPM,
  scoreCandidate,
  buildProxy,
  encodeFull,
  verifyFull,
  searchEncoder,
  pickWinner,
  buildCandidates,
  summarize,
  losslessRepack,
};
