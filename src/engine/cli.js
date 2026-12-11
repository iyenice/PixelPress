'use strict';
const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { SPEED } = require('./codecs');
const { expandPaths } = require('./safety');
const { runBatch } = require('./pipeline');

const DEFAULT_OPTS = {
  mode: 'smart', speed: 'instant', target: 80, formats: { jpegli: true, mozjpeg: true, webp: false, avif: false, jxl: false },
  compatMargin: 10, pngLossy: false, heicAlwaysConvert: false, autoRotate: true, outputMode: 'sub', progressive: true, progressiveLevel: 'auto', chroma444: false, resize: null, metadata: 'all',
  keepDates: true, threads: 4, avifSpeed: 6, oxipngLevel: 3, minSavings: 5, skipBelowQuality: 75,
};

const CLI_HELP = `PixelPress command line

  pixelpress <files or folders...> [options]

Output (default: a "compressed" folder next to each original)
  --out <folder>       write results into this folder (sub-folders are kept)
  --replace            replace the originals (originals go to the Recycle Bin)

Options
  --speed <s>          instant (default), fast, balanced, max
  --quality <n>        quality target 60-95 (default 80 = Auto)
  --pack <mode>        JPEG packing: auto (default), smallest, faster, fastest
  --resize <m:n>       make photos smaller: long:2048, width:1920, height:1080, percent:50 or mp:12
                       (never enlarges; PNG files are not resized)
  --metadata <mode>    all (default), no-location (remove GPS and place names), none (remove
                       everything except the colour profile)
  --jobs <n>           photos processed at the same time (default: CPU cores, max 16)
  --min-saving <n>     keep the original if the saving is under n percent (default 5)
  --skip-below <n>     do not re-compress JPEGs below this quality (default 75, 0 = off)
  --no-rotate          do not turn rotated photos upright
  --report <file>      write a report (.csv or .json)
  --quiet              only print the summary
  --help               this text

Exit code: 0 all fine, 1 at least one file failed, 2 wrong arguments.`;

const { resizeSpec } = require('./inputs');
const CLI_PACK = { auto: 'auto', smallest: 2, faster: 1, fastest: 0 };

function parseCli(argv) {
  const o = { paths: [], opts: { ...DEFAULT_OPTS, formats: { ...DEFAULT_OPTS.formats }, threads: Math.max(1, Math.min(os.cpus().length, 16)) }, outRoot: null, report: null, quiet: false, help: false };
  const num = (v, lo, hi, name) => { const n = Number(v); if (v == null || !Number.isFinite(n) || n < lo || n > hi) throw new Error(`${name} needs a number from ${lo} to ${hi}`); return n; };
  let hasOut = false, hasReplace = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--help' || a === '-h' || a === '/?') o.help = true;
    else if (a === '--out') { hasOut = true; o.outRoot = path.resolve(next()); o.opts.outputMode = 'folder'; }
    else if (a === '--replace') { hasReplace = true; o.opts.outputMode = 'overwrite'; }
    else if (a === '--speed') { const v = next(); if (!SPEED[v]) throw new Error('--speed must be instant, fast, balanced or max'); o.opts.speed = v; }
    else if (a === '--quality') o.opts.target = num(next(), 60, 95, '--quality');
    else if (a === '--pack') { const v = next(); if (!Object.prototype.hasOwnProperty.call(CLI_PACK, v)) throw new Error('--pack must be auto, smallest, faster or fastest'); o.opts.progressiveLevel = CLI_PACK[v]; }
    else if (a === '--jobs') o.opts.threads = Math.round(num(next(), 1, 64, '--jobs'));
    else if (a === '--resize') { const v = next(); const r = resizeSpec(v); if (!r) throw new Error('--resize needs long:<px>, width:<px>, height:<px>, percent:<1-99> or mp:<megapixels>'); o.opts.resize = r; }
    else if (a === '--metadata') { const v = next(); if (!['all', 'no-location', 'none'].includes(v)) throw new Error('--metadata must be all, no-location or none'); o.opts.metadata = v; }
    else if (a === '--min-saving') o.opts.minSavings = num(next(), 0, 50, '--min-saving');
    else if (a === '--skip-below') o.opts.skipBelowQuality = num(next(), 0, 95, '--skip-below');
    else if (a === '--no-rotate') o.opts.autoRotate = false;
    else if (a === '--report') o.report = path.resolve(next());
    else if (a === '--quiet') o.quiet = true;
    else if (/^--/.test(a)) { if (/^--(no-sandbox|remote-debugging|enable-|disable-|user-data-dir|inspect)/.test(a)) continue; throw new Error(`Unknown option ${a}`); }
    else o.paths.push(path.resolve(a));
  }
  if (hasOut && hasReplace) throw new Error('Use either --out or --replace, not both');
  return o;
}

async function runCli(argv) {
  let c;
  try { c = parseCli(argv); } catch (e) { console.log('Error: ' + e.message + '\n\n' + CLI_HELP); return 2; }
  if (c.help || !c.paths.length) { console.log(CLI_HELP); return c.help ? 0 : 2; }
  const missing = c.paths.filter((p) => !fs.existsSync(p));
  if (missing.length) { console.log('Error: not found: ' + missing.join(', ')); return 2; }
  process.env.PIXELPRESS_JOURNAL = path.join(app.getPath('userData'), `cli-journal-${process.pid}.log`); // per-process CLI journal, recovered on GUI startup if crashed
  const files = await expandPaths(c.paths);
  if (!files.length) { console.log('No supported images found (JPEG, HEIC, PNG, WebP, TIFF).'); return 0; }
  if (c.outRoot) await fsp.mkdir(c.outRoot, { recursive: true });
  const mb = (n) => (n / 1048576).toFixed(2) + ' MB';
  const rows = new Array(files.length); let done = 0;
  const t0 = Date.now();
  await runBatch(files, c.opts, c.outRoot, (d) => {
    if (d.status !== 'done' && d.status !== 'error') return;
    const f = files[d.idx]; done++;
    const what = d.status === 'error' ? 'error' : d.keptOriginal ? 'kept' : d.lossless ? 'lossless' : 'optimized';
    rows[d.idx] = {
      file: f.path, result: what, before: f.size, after: d.status === 'error' ? f.size : d.newSize, output: d.dest || '',
      encoder: d.winner ? d.winner.label : '', setting: d.winner ? d.winner.setting : '', note: d.error || (d.errors || []).join('; '),
    };
    if (!c.quiet) {
      const r = rows[d.idx], pct = r.before ? Math.round((1 - r.after / r.before) * 100) : 0;
      console.log(`[${done}/${files.length}] ${path.basename(f.path)}  ${what === 'error' ? 'ERROR ' + r.note : what === 'kept' ? 'kept' + (r.note ? ' (' + r.note + ')' : '') : `${mb(r.before)} -> ${mb(r.after)}  -${pct}%  ${r.encoder} ${r.setting}`}`);
    }
  });
  const all = rows.filter(Boolean);
  const before = all.reduce((a, r) => a + r.before, 0), after = all.reduce((a, r) => a + r.after, 0);
  const errs = all.filter((r) => r.result === 'error').length;
  console.log(`\n${all.length} files: ${all.filter((r) => r.result === 'optimized' || r.result === 'lossless').length} optimized, ${all.filter((r) => r.result === 'kept').length} kept, ${errs} failed`);
  console.log(`${mb(before)} -> ${mb(after)}  saved ${mb(before - after)} (${before ? Math.round((1 - after / before) * 100) : 0}%) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (c.report) {
    try {
      if (/\.json$/i.test(c.report)) await fsp.writeFile(c.report, JSON.stringify({ files: all, before, after }, null, 2));
      else {
        const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
        await fsp.writeFile(c.report, '\uFEFF' + ['file,result,before_bytes,after_bytes,saved_percent,encoder,setting,output,note',
          ...all.map((r) => [q(r.file), r.result, r.before, r.after, r.before ? ((1 - r.after / r.before) * 100).toFixed(1) : 0, q(r.encoder), q(r.setting), q(r.output), q(r.note)].join(','))].join('\r\n') + '\r\n');
      }
      console.log('Report: ' + c.report);
    } catch (e) { console.log('Could not write the report: ' + e.message); }
  }
  return errs ? 1 : 0;
}

module.exports = {
  DEFAULT_OPTS,
  CLI_HELP,
  CLI_PACK,
  parseCli,
  runCli,
};
