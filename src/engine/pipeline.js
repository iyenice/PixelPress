'use strict';
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const {
  NULDEV,
  resetProfile,
  getProfile,
  run,
  slotted,
  memAcquire,
  memRelease,
  mkWorkDir,
  logLine,
  killChildren,
  friendlyError,
} = require('./runtime');
const {
  sniff,
  jpegCheckResult,
  optimizedBy,
  imageDims,
  memEstimate,
  jpegQuality,
} = require('./media');
const {
  LOSSLESS_WIN,
  buildCandidates,
  summarize,
  losslessRepack,
} = require('./codecs');
const {
  BACKUP_DIR,
  clearReservedPaths,
  destinationFor,
  outDirFor,
  verifyOutput,
  initDateQueue,
  clearDateQueue,
  flushDates,
  journalLog,
  journalStart,
  journalEnd,
  initUndoLog,
  takeUndoLog,
  placeOutput,
  copyKeptOriginal,
  saveUndo,
  serializeSrc,
} = require('./safety');

const sniffExt = (e) => /^\.(jpe?g|jfif)$/i.test(e || '');

async function compressOne(file, opts, outRoot, onStage) {
  return serializeSrc(file.path, async () => {
    let head = null;
    try {
      const fd = await fsp.open(file.path, 'r');
      try { const buf = Buffer.alloc(256 * 1024); const { bytesRead } = await fd.read(buf, 0, buf.length, 0); head = buf.subarray(0, bytesRead); }
      finally { await fd.close(); }
    } catch {}
    const need = memEstimate(head && imageDims(head), opts.speed);
    onStage('Waiting for memory');
    const got = await memAcquire(need);
    onStage('Reading file'); // the memory wait is over: never leave that label on a photo that is being worked on
    try { return await compressOneInner(file, opts, outRoot, onStage); } finally { memRelease(got); }
  });
}

async function compressOneInner(file, opts, outRootIn, onStage) {
  const outRoot = outDirFor(outRootIn, file, opts);
  const src = file.path;
  let tmp = null;
  // Original stays as it is - unless a lossless repack (identical pixels) saves at least 2 %.
  const keepOrRepack = async (note, extra, summary = [], keepExt = null) => {
    const jext = keepExt || (path.extname(src).toLowerCase() === '.jfif' ? '.jpg' : path.extname(src));
    if (opts.losslessFallback !== false && /\.(jpe?g|jfif)$/i.test(keepExt || src)) {
      onStage('Lossless repack');
      if (!tmp) tmp = await mkWorkDir();
      const ll = await losslessRepack(src, tmp, opts);
      if (ll && ll.size <= file.size * (1 - Math.max(0, opts.minLosslessSavings ?? 2) / 100)) {
        const f = path.join(tmp, ll.file);
        await verifyOutput(f, ll.dims);
        const st = await fsp.stat(src);
        const dest = await destinationFor(src, jext, opts, outRoot);
        const placed = await placeOutput(f, dest, src, opts, st);
        const errs = [...note.filter((n) => !/original kept/.test(n)), 'Repacked without any pixel change (lossless)'];
        if (placed.backup) errs.push(`No Recycle Bin on this drive - original kept in "${BACKUP_DIR}"`);
        journalLog({ ev: 'done', src });
        return { ok: true, dest, newSize: ll.size, keptOriginal: false, lossless: true, winner: { ...LOSSLESS_WIN }, candidates: summary, errors: errs, ...extra };
      }
    }
    if (opts.outputMode === 'overwrite') return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note, ...extra };
    const dest = await copyKeptOriginal(src, jext, opts, outRoot);
    return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note, ...extra };
  };
  try {
    if (!opts.reoptimize) {
      let hb;
      const fd = await fsp.open(src, 'r');
      try { const buf = Buffer.alloc(256 * 1024); const { bytesRead } = await fd.read(buf, 0, buf.length, 0); hb = buf.subarray(0, bytesRead); }
      finally { await fd.close(); }
      if (sniff(hb) === 'jpeg') {
        const rawExt = path.extname(src), lowExt = rawExt.toLowerCase();
        const jExt = /^\.(jpe?g|jfif)$/.test(lowExt) ? (lowExt === '.jfif' ? '.jpg' : rawExt) : '.jpg';
        const by = optimizedBy(hb);
        if (by) {
          const note = [`Already optimized by ${by} - kept as is (re-compressing would add loss)`];
          if (opts.outputMode === 'overwrite') return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: [], errors: note, alreadyOptimized: by };
          const dest = await copyKeptOriginal(src, jExt, opts, outRoot);
          return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: [], errors: note, alreadyOptimized: by };
        }
        // Already heavily compressed (messaging apps, web downloads): re-compressing only adds loss.
        const q = jpegQuality(hb), minQ = opts.skipBelowQuality ?? 75;
        if (q != null && minQ > 0 && q < minQ) {
          // Still verify the JPEG isn't truncated or damaged before treating it as a valid kept file.
          if (!tmp) tmp = await mkWorkDir();
          await fsp.copyFile(src, path.join(tmp, 'chk.jpg'));
          onStage('Checking file');
          const chk = await slotted(1, () => run('djpeg', ['-scale', '1/8', '-outfile', NULDEV, 'chk.jpg'], tmp));
          const state = jpegCheckResult(chk);
          if (state === 'truncated') throw new Error('JPEG is truncated or damaged (no end marker) - skipped to avoid saving a broken image');
          if (state === 'damaged') throw new Error('JPEG data is damaged - original left untouched (re-saving would bake in the damage)');
          return await keepOrRepack([`Already heavily compressed (JPEG quality about ${q}) - not re-compressed`], { sourceQuality: q }, [], jExt);
        }
      }
    }
    let b;
    try { b = await buildCandidates(file, opts, onStage); }
    catch (e) { if (e.keepLossless) return await keepOrRepack([e.message]); throw e; }
    tmp = b.tmp;
    const { candidates, errors, winner, ext } = b;
    const summary = summarize(candidates);
    if (!winner) {
      if (!errors.length || errors.every((x) => /skipped/.test(x))) {
        // Nothing applicable (e.g. transparent HEIC with JPEG-only output): keep the original untouched.
        const note = ['No enabled format supports this image (transparency) - original kept'];
        if (opts.outputMode === 'overwrite') return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
        const dest = await copyKeptOriginal(src, ext, opts, outRoot);
        return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
      }
      // Every result was turned down by a quality check (nothing failed technically): the photo
      // cannot be made smaller at this quality, so keep it - that is a result, not an error.
      if (errors.length && errors.every((x) => /- rejected$|skipped/.test(x))) {
        const note = ['No result passed the quality check at this target - original kept', ...errors];
        if (!b.ctx.isHeic && sniffExt(ext)) return await keepOrRepack(note, {}, summary, ext.toLowerCase() === '.jfif' ? '.jpg' : ext);
        if (opts.outputMode === 'overwrite') return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
        const dest = await copyKeptOriginal(src, ext, opts, outRoot);
        return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
      }
      return { ok: false, error: errors.join(' | '), candidates: summary };
    }

    let keptOriginal = false;
    let finalTmp = path.join(tmp, winner.file);
    // Same-format output: keep the original extension case (IMG_1.JPG stays .JPG, IMG_1.PNG stays .PNG),
    // so the name is unchanged in replace mode - it matters on case-sensitive drives such as a NAS.
    const sameExt = (winner.ext === '.jpg' && /\.jpe?g$/i.test(src)) || (winner.ext === '.png' && /\.png$/i.test(src));
    let outExt = sameExt ? path.extname(src) : winner.ext;
    let newSize = winner.size;
    const forceConvert = b.ctx.isHeic && opts.heicAlwaysConvert;
    const minSave = Math.max(0, opts.minSavings ?? 5) / 100;
    if (newSize > file.size * (1 - minSave) && !forceConvert) {
      errors.push(newSize < file.size ? `Saving under ${Math.round(minSave * 100)}% - original kept` : 'Already as small as it can get at this quality - original kept');
      keptOriginal = true; finalTmp = src; outExt = ext.toLowerCase() === '.jfif' ? '.jpg' : ext; newSize = file.size;
    }
    const srcStat = await fsp.stat(src);
    if (keptOriginal && !b.ctx.isHeic && /\.(jpe?g|jfif)$/i.test(ext)) return await keepOrRepack(errors, {}, summary, outExt);
    if (opts.outputMode === 'overwrite' && keptOriginal) {
      return { ok: true, dest: src, newSize, keptOriginal, winner: null, candidates: summary, errors };
    }
    if (!keptOriginal) {
      const d0 = b.ctx.dims;
      await verifyOutput(finalTmp, d0 && winner.ext === '.jpg' ? d0 : null);
    }
    const dest = await destinationFor(src, outExt, opts, outRoot);
    const placed = await placeOutput(finalTmp, dest, src, opts, srcStat);
    if (placed.backup) errors.push(`No Recycle Bin on this drive - original kept in "${BACKUP_DIR}"`);
    journalLog({ ev: 'done', src });

    return {
      ok: true, dest, newSize, keptOriginal, candidates: summary, errors,
      winner: keptOriginal ? null : { key: winner.key, label: winner.label, score: winner.score, grain: winner.grain, ba: winner.ba, setting: winner.setting, ext: winner.ext, belowTarget: !!winner.belowTarget },
    };
  } catch (e) {
    return { ok: false, error: friendlyError(e) };
  } finally {
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

let cancelFlag = false;
function cancelBatch() {
  cancelFlag = true;
  killChildren();
}

/** One batch at a time: a batch owns the journal, the undo list, the reserved names and the
 *  date queue, so a second call waits for the running one instead of sharing them. */
let batchChain = Promise.resolve();
function runBatch(files, opts, outRoot, send) {
  const p = batchChain.then(() => runBatchNow(files, opts, outRoot, send));
  batchChain = p.catch(() => {});
  return p;
}

async function runBatchNow(files, opts, outRoot, send) {
  cancelFlag = false;
  clearReservedPaths();
  journalStart(files.length);
  initUndoLog();
  initDateQueue();
  resetProfile();
  const started = Date.now();
  const workers = Math.max(1, Math.min(opts.threads || 1, files.length));
  let i = 0;
  async function worker() {
    while (!cancelFlag && i < files.length) {
      const idx = i++;
      send({ idx, status: 'working', stage: 'starting' });
      const r = await compressOne(files[idx], opts, outRoot, (stage) => send({ idx, status: 'working', stage }));
      if (cancelFlag && !r.ok) { send({ idx, status: 'queued' }); continue; } // stopped by Cancel, nothing was changed
      if (!r.ok) logLine(`${files[idx].path}: ${r.error}`);
      send({ idx, status: r.ok ? 'done' : 'error', ...r });
    }
  }
  try { await Promise.all(Array.from({ length: workers }, worker)); }
  finally { await flushDates(); clearDateQueue(); }
  journalEnd();
  const ms = Date.now() - started;
  logLine(`batch: ${files.length} files, ${opts.speed}, ${workers} jobs, ${(ms / 1000).toFixed(1)} s (${Math.round(ms / Math.max(1, files.length))} ms/photo), tools ${JSON.stringify(getProfile())}`);
  const entries = takeUndoLog();
  if (entries.length) saveUndo({ when: started, mode: opts.outputMode, entries });
  return { cancelled: cancelFlag, undoable: entries.length };
}

module.exports = {
  compressOne,
  runBatch,
  cancelBatch,
};
