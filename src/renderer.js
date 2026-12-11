'use strict';
const $ = (id) => document.getElementById(id);
const API = window.api;

let files = [];          // { path, size, status, result }
let running = false;
let outRoot = null;

// ---------------- settings ----------------
const LS = 'pixelpress.settings.v4';
const defaults = {
  mode: 'smart', speed: 'instant', target: 80, formats: { jpegli: true, mozjpeg: true, webp: false, avif: false, jxl: false },
  compatMargin: 10, pngLossy: false, heicAlwaysConvert: false, autoRotate: true, outputMode: 'sub', progressive: true, progressiveLevel: 'auto', chroma444: false,
  keepDates: true, threads: 4, avifSpeed: 6, oxipngLevel: 3, minSavings: 5, skipBelowQuality: 75,
};
let S;
try { S = Object.assign({}, defaults, JSON.parse(localStorage.getItem(LS) || '{}')); } catch { S = { ...defaults }; }
S.formats = Object.assign({}, defaults.formats, S.formats);
const save = () => { try { localStorage.setItem(LS, JSON.stringify(S)); } catch {} };

function seg(id, key, onChange) {
  const el = $(id);
  const paint = () => el.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(S[key])));
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    S[key] = b.dataset.v; paint(); save(); onChange && onChange();
  });
  paint();
}
function slider(id, key, valId, fmt = (v) => v) {
  const el = $(id);
  el.value = S[key]; $(valId).textContent = fmt(S[key]);
  el.addEventListener('input', () => { S[key] = Number(el.value); $(valId).textContent = fmt(S[key]); save(); paintPresets(); });
}
function check(id, key, onChange) {
  const el = $(id); el.checked = !!S[key];
  el.addEventListener('change', () => { S[key] = el.checked; save(); onChange && onChange(); });
}

seg('modeSeg', 'mode', paintMode);
const SPEED_NOTES = {
  instant: 'Like JPEGmini: one fast Jpegli pass at a measured setting, no quality checks. Under a second per photo.',
  fast: 'Jpegli only, up to 3 attempts per photo, no final Butteraugli check.',
  balanced: 'Jpegli and MozJPEG compete; one final Butteraugli check on the riskiest areas.',
  max: 'Every enabled encoder, finer search, final Butteraugli check. Slowest.',
};
seg('speedSeg', 'speed', () => { $('speedNote').textContent = SPEED_NOTES[S.speed] || ''; });
$('speedNote').textContent = SPEED_NOTES[S.speed] || '';
function paintMode() { $('smartBox').hidden = S.mode !== 'smart'; $('losslessNote').hidden = S.mode === 'smart'; }
paintMode();

slider('target', 'target', 'targetVal');
function paintPresets() {
  $('targetPresets').querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.v) === S.target));
}
$('targetPresets').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.target = Number(b.dataset.v); $('target').value = S.target; $('targetVal').textContent = S.target; save(); paintPresets();
});
paintPresets();

document.querySelectorAll('[data-fmt]').forEach((cb) => {
  cb.checked = !!S.formats[cb.dataset.fmt];
  cb.addEventListener('change', () => { S.formats[cb.dataset.fmt] = cb.checked; save(); });
});
const FMT_PRESETS = {
  compat: { jpegli: true, mozjpeg: true, webp: false, avif: false, jxl: false },
  web: { jpegli: true, mozjpeg: false, webp: true, avif: true, jxl: false },
  all: { jpegli: true, mozjpeg: true, webp: true, avif: true, jxl: true },
};
$('fmtPresets').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.formats = { ...FMT_PRESETS[b.dataset.p] }; save();
  document.querySelectorAll('[data-fmt]').forEach((cb) => (cb.checked = S.formats[cb.dataset.fmt]));
});

slider('margin', 'compatMargin', 'marginVal', (v) => v + '%');
check('pngLossy', 'pngLossy');
check('heicAlwaysConvert', 'heicAlwaysConvert');
const progSel = $('progressiveLevel');
const normProg = (v) => (v === 0 || v === 1 || v === 2 ? v : v === '0' || v === '1' || v === '2' ? Number(v) : 'auto');
S.progressiveLevel = normProg(S.progressiveLevel);
progSel.value = String(S.progressiveLevel);
const syncProgLevel = () => { progSel.disabled = !S.progressive; };
syncProgLevel();
progSel.addEventListener('change', () => { S.progressiveLevel = normProg(progSel.value); save(); });

check('progressive', 'progressive', syncProgLevel);
check('chroma444', 'chroma444');
check('keepDates', 'keepDates');
check('autoRotate', 'autoRotate');
slider('minSavings', 'minSavings', 'minSavVal', (v) => v + '%');
slider('skipBelowQuality', 'skipBelowQuality', 'skipQVal', (v) => (+v ? v : 'off'));
slider('threads', 'threads', 'threadsVal');
slider('avifSpeed', 'avifSpeed', 'avifVal');
slider('oxLevel', 'oxipngLevel', 'oxVal');

API.cpuCount().then((n) => {
  const max = Math.max(2, n);
  $('threads').max = max;
  // One photo uses one core, so the default is one job per core (the memory budget still limits
  // big photos). Set once; after that the slider is the user's.
  if (!S.threadsAuto) { S.threads = Math.max(1, Math.min(n, 16)); S.threadsAuto = true; save(); }
  else {
    const clamped = Math.max(1, Math.min(max, Number(S.threads) || 1));
    if (clamped !== S.threads) { S.threads = clamped; save(); }
  }
  $('threads').value = S.threads;
  $('threadsVal').textContent = S.threads;
});

const outSel = $('outputMode');
outSel.value = S.outputMode === 'overwrite' ? 'overwrite' : 'sub';
S.outputMode = outSel.value;
outSel.addEventListener('change', async () => {
  if (outSel.value === 'folder') {
    const p = await API.pickOutput();
    if (!p) { outSel.value = S.outputMode; return; }
    outRoot = p; $('outFolder').textContent = '→ ' + p; $('outFolder').hidden = false;
  } else if (outSel.value === 'overwrite') {
    if (!confirm('Optimized files will replace the originals. Originals are moved to the Recycle Bin. Continue?')) {
      outSel.value = S.outputMode; return;
    }
    $('outFolder').hidden = true;
  } else {
    $('outFolder').hidden = true;
  }
  S.outputMode = outSel.value; save();
});
$('outFolder').addEventListener('click', async () => {
  const p = await API.pickOutput(); if (p) { outRoot = p; $('outFolder').textContent = '→ ' + p; }
});

// ---------------- list ----------------
const fmtBytes = (n) => {
  if (n == null) return '';
  const sign = n < 0 ? '−' : '';
  const a = Math.abs(n);
  if (a < 1024) return sign + a + ' B';
  if (a < 1024 * 1024) return sign + (a / 1024).toFixed(1) + ' KB';
  return sign + (a / 1024 / 1024).toFixed(2) + ' MB';
};
const fmtPct = (p) => (p > 0 ? '−' + p + '%' : p < 0 ? '+' + (-p) + '%' : '0%');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const baseName = (p) => p.split(/[\\/]/).pop();
const dirName = (p) => p.split(/[\\/]/).slice(0, -1).join('\\');
const fileUrl = (p) => {
  const norm = p.replace(/\\/g, '/');
  const prefix = norm.startsWith('//') ? 'file:' : norm.startsWith('/') ? 'file://' : 'file:///';
  return prefix + encodeURI(norm).replace(/#/g, '%23').replace(/\?/g, '%3F');
};

function addFiles(list) {
  if (running || !list || !list.length) return;
  const seen = new Set(files.map((f) => f.path.toLowerCase()));
  let added = 0;
  for (const f of list) if (!seen.has(f.path.toLowerCase())) { files.push({ ...f, status: 'queued' }); seen.add(f.path.toLowerCase()); added++; }
  if (!added) return;
  if (batch && batch.ended) batch = null;
  render();
}

function qClass(s) { return s == null ? '' : s >= 85 ? 'q-hi' : s >= 70 ? 'q-mid' : 'q-lo'; }

function rowHtml(f, i) {
  const r = f.result || {};
  const saved = r.ok && !r.keptOriginal && f.size > 0 ? Math.round((1 - r.newSize / f.size) * 100) : null;
  let status;
  if (f.status === 'working') status = `<span class="pill working">working</span> <span class="stage">${esc(f.stage || '')}</span>`;
  else if (f.status === 'done') status = r.keptOriginal ? '<span class="pill kept">already optimal</span>' : '<span class="pill done">done</span>';
  else if (f.status === 'error') status = `<span class="pill error" title="${esc(r.error || '')}">error</span>`;
  else status = '<span class="pill">queued</span>';
  const w = r.winner;
  const winner = w ? `<span class="win">${esc(w.label)}<small>${esc(w.setting)}</small></span>` : (r.ok ? '<span class="win"><small>original kept</small></span>' : '');
  const canCompare = r.ok && !r.keptOriginal && !f.overwritten && r.dest && r.dest.toLowerCase() !== f.path.toLowerCase() && /\.(jpe?g|png|webp|avif)$/i.test(r.dest) && !/\.hei[cf]$/i.test(f.path);
  const hasDetail = (r.candidates && r.candidates.length) || (r.errors && r.errors.length);
  return `<tr data-i="${i}">
    <td><div class="fname">${esc(baseName(f.path))}</div><div class="fdir">${esc(dirName(f.path))}</div></td>
    <td class="r">${fmtBytes(f.size)}</td>
    <td class="r">${r.ok ? fmtBytes(r.newSize) : ''}</td>
    <td class="r">${saved != null ? `<span class="saved${saved < 0 ? ' up' : ''}">${fmtPct(saved)}</span>` : ''}</td>
    <td>${winner}</td>
    <td class="r ${qClass(w && w.score)}">${w && w.score != null ? w.score.toFixed(1) : ''}</td>
    <td>${status}</td>
    <td><div class="act">
      ${hasDetail ? '<button data-a="detail" title="All encoder results">ⓘ</button>' : ''}
      ${canCompare ? '<button data-a="cmp" title="Compare">Compare</button>' : ''}
      ${r.ok ? '<button data-a="reveal" title="Show in folder">📁</button>' : ''}
      ${!running && f.status !== 'working' ? '<button data-a="rm" title="Remove">✕</button>' : ''}
    </div></td></tr>`;
}

function render() {
  const has = files.length > 0;
  $('drop').hidden = has; $('listWrap').hidden = !has;
  $('rows').innerHTML = files.map(rowHtml).join('');
  $('start').disabled = !has || running || single.busy;
  $('clear').disabled = running;
  $('addFiles').disabled = running;
  $('addFolder').disabled = running;
  syncSingleButtons();
  stats();
}
function renderRow(i) {
  const tr = $('rows').querySelector(`tr[data-i="${i}"]`);
  if (tr) tr.outerHTML = rowHtml(files[i], i); else render();
  stats();
}
function stats() {
  const done = files.filter((f) => f.status === 'done' || f.status === 'error').length;
  const okFiles = files.filter((f) => f.result && f.result.ok);
  const before = okFiles.reduce((a, f) => a + f.size, 0);
  const after = okFiles.reduce((a, f) => a + f.result.newSize, 0);
  const diff = before - after;
  const sp = before ? Math.round((diff / before) * 100) : 0;
  $('statFiles').textContent = running ? `${done} / ${files.length} processed` : `${files.length} file${files.length === 1 ? '' : 's'}`;
  $('statSaved').textContent = before
    ? (diff >= 0 ? `${fmtBytes(before)} → ${fmtBytes(after)}  ·  saved ${fmtBytes(diff)} (${sp}%)`
                 : `${fmtBytes(before)} → ${fmtBytes(after)}  ·  +${fmtBytes(-diff)} (+${-sp}%)`)
    : '';
  $('barFill').style.width = files.length ? (done / files.length) * 100 + '%' : '0';
  paintStats();
}

$('rows').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const i = Number(b.closest('tr').dataset.i); const f = files[i];
  if (!f) return;
  if (b.dataset.a === 'reveal') API.reveal(f.result.dest);
  if (b.dataset.a === 'rm') {
    if (running) return;
    files.splice(i, 1);
    if (!files.length) batch = null;
    else if (batch) batch.idxs = batch.idxs.filter((x) => x !== i).map((x) => (x > i ? x - 1 : x));
    render();
  }
  if (b.dataset.a === 'cmp') openCompare(f);
  if (b.dataset.a === 'detail') showDetail(f, b);
});
$('rows').addEventListener('dblclick', (e) => {
  const tr = e.target.closest('tr'); if (!tr) return;
  const f = files[Number(tr.dataset.i)];
  if (f && f.result && f.result.ok) API.open(f.result.dest);
});

function showDetail(f, anchor) {
  const r = f.result, d = $('detail');
  const wl = r.winner && r.winner.label;
  const rows = (r.candidates || []).map((c) => {
    const cls = c.label === wl ? 'w' : c.belowTarget ? 'm' : '';
    return `<tr class="${cls}"><td>${esc(c.label)}</td><td>${esc(c.setting)}</td><td class="r">${fmtBytes(c.size)}</td><td class="r">${c.score != null ? c.score.toFixed(1) : ''}</td></tr>`;
  }).join('');
  const errs = (r.errors || []).length ? `<div class="err">${r.errors.map(esc).join('<br>')}</div>` : '';
  d.innerHTML = (rows ? `<table><tr><td><b>Encoder</b></td><td><b>Setting</b></td><td class="r"><b>Size</b></td><td class="r"><b>Score</b></td></tr>${rows}</table>` : '') + errs;
  d.hidden = false;
  const rc = anchor.getBoundingClientRect();
  d.style.top = Math.max(10, Math.min(rc.bottom + 6, window.innerHeight - d.offsetHeight - 10)) + 'px';
  d.style.left = Math.max(10, rc.right - d.offsetWidth) + 'px';
}
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#detail') && !e.target.closest('[data-a="detail"]')) $('detail').hidden = true; });

// ---------------- input ----------------
$('addFiles').onclick = async () => { if (!running) addFiles(await API.pickFiles()); };
$('addFolder').onclick = async () => { if (!running) addFiles(await API.pickFolderInput()); };
$('clear').onclick = () => { if (!running) { files = []; batch = null; render(); } };

function dropZone(el, onPaths) {
  let depth = 0;
  el.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; el.classList.add('over'); });
  el.addEventListener('dragover', (e) => e.preventDefault());
  el.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; el.classList.remove('over'); } });
  el.addEventListener('drop', async (e) => {
    e.preventDefault(); depth = 0; el.classList.remove('over');
    const paths = [...e.dataTransfer.files].map((f) => API.pathFor(f)).filter(Boolean);
    if (paths.length) onPaths(paths);
  });
}
dropZone($('batchView'), async (paths) => { if (!running) addFiles(await API.expand(paths)); });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

// ---------------- tabs ----------------
let tab = 'batch';
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  tab = b.dataset.v;
  $('tabs').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
  $('batchView').hidden = tab !== 'batch'; $('batchTools').hidden = tab !== 'batch';
  $('singleView').hidden = tab !== 'single'; $('singleTools').hidden = tab !== 'single';
  if (tab === 'single' && single.res) requestAnimationFrame(sLayout);
});

// ---------------- statistics ----------------
const ENC_COLORS = { Jpegli: '#4f8cff', MozJPEG: '#7cc4ff', WebP: '#3ecf8e', AVIF: '#c77dff', 'JPEG XL': '#ff9f43',
  'JPEG XL lossless': '#ffc58f', 'PNG (oxipng)': '#9fd3a8', 'WebP lossless': '#8de0b8', 'Lossless repack': '#f2cc59', Original: '#5d657a' };
const AT = 'pixelpress.alltime';
let allTime;
try { allTime = JSON.parse(localStorage.getItem(AT)) || null; } catch { allTime = null; }
if (!allTime || typeof allTime !== 'object') allTime = { images: 0, before: 0, after: 0, batches: 0, history: [] };
allTime.images = Number(allTime.images) || 0;
allTime.before = Number(allTime.before) || 0;
allTime.after = Number(allTime.after) || 0;
allTime.batches = Number(allTime.batches) || 0;
if (!Array.isArray(allTime.history)) allTime.history = [];
const saveAll = () => { try { localStorage.setItem(AT, JSON.stringify(allTime)); } catch {} };

let batch = null; // { idxs:[], started, ended }
let lastCounted = null;
let lastBatchWhen = null;

function batchStats(idxs) {
  const done = idxs.map((i) => files[i]).filter((f) => f && f.result && f.result.ok);
  const before = done.reduce((a, f) => a + f.size, 0);
  const after = done.reduce((a, f) => a + f.result.newSize, 0);
  // measured quality scores only: a lossless result's fixed 100 is not a measurement
  const scores = done.map((f) => { const w = f.result.winner; return w && !f.result.lossless && w.key !== 'lossless' && !/^ll_/.test(w.key || '') ? w.score : null; }).filter((x) => x != null);
  const pcts = done.filter((f) => f.size > 0).map((f) => 1 - f.result.newSize / f.size);
  const wins = {};
  for (const f of done) { const k = f.result.winner ? f.result.winner.label : 'Original'; wins[k] = (wins[k] || 0) + 1; }
  const errors = idxs.filter((i) => files[i] && files[i].status === 'error').length;
  return { count: done.length, errors, before, after,
    avgScore: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
    best: pcts.length ? Math.max(...pcts) : null, worst: pcts.length ? Math.min(...pcts) : null, wins };
}
const pct = (b, a) => (b ? Math.round((1 - a / b) * 1000) / 10 : 0);
const fmtTime = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? s + ' s' : `${Math.floor(s / 60)} min ${s % 60} s`; };

function winsHtml(wins) {
  const tot = Object.values(wins).reduce((a, b) => a + b, 0);
  if (!tot) return '';
  const ent = Object.entries(wins).sort((a, b) => b[1] - a[1]);
  const bars = ent.map(([k, v]) => `<div style="width:${(v / tot) * 100}%;background:${ENC_COLORS[k] || '#888'}" title="${esc(k)}: ${v}"></div>`).join('');
  const leg = ent.map(([k, v]) => `<span><i style="background:${ENC_COLORS[k] || '#888'}"></i>${esc(k)} ${v}</span>`).join('');
  return { bars, leg };
}

function paintStats() {
  const idxs = batch ? batch.idxs : files.map((_, i) => i);
  const st = batchStats(idxs);
  const total = batch ? batch.idxs.length : files.length;
  const diff = st.before - st.after;
  $('bState').textContent = batch ? (batch.ended ? 'finished' : 'running…') : (files.length ? 'not started' : '');
  $('bSaved').textContent = st.count ? (diff >= 0 ? fmtBytes(diff) : '+' + fmtBytes(-diff)) : '—';
  $('bPct').textContent = st.count ? fmtPct(pct(st.before, st.after)) : '';
  $('bSub').textContent = total ? `${st.count} of ${total} images done${st.errors ? ` · ${st.errors} failed` : ''}` : 'Drop images to start';
  $('bCount').textContent = total;
  $('bSizes').textContent = st.count ? `${fmtBytes(st.before)} → ${fmtBytes(st.after)}` : '—';
  $('bScore').textContent = st.avgScore != null ? st.avgScore.toFixed(1) : '—';
  $('bRange').textContent = st.best != null ? `${fmtPct(Math.round(st.best * 100))} / ${fmtPct(Math.round(st.worst * 100))}` : '—';
  $('bTime').textContent = batch ? fmtTime((batch.ended || Date.now()) - batch.started) : '—';
  const w = winsHtml(st.wins);
  $('bWins').innerHTML = w ? w.bars : '';
  let leg = $('bWins').nextElementSibling;
  if (!leg || !leg.classList.contains('enc-legend')) { leg = document.createElement('div'); leg.className = 'enc-legend'; $('bWins').after(leg); }
  leg.innerHTML = w ? w.leg : '';

  $('aSaved').textContent = fmtBytes(allTime.before - allTime.after);
  $('aPct').textContent = allTime.before ? fmtPct(pct(allTime.before, allTime.after)) : '';
  $('aImages').textContent = allTime.images.toLocaleString();
  $('aBatches').textContent = allTime.batches.toLocaleString();
  $('aBefore').textContent = fmtBytes(allTime.before);
}
setInterval(() => { if (running) paintStats(); }, 1000);

function paintHistory() {
  const h = allTime.history;
  $('history').innerHTML = h.length ? `<table><tr><th>Date</th><th class="r">Images</th><th class="r">Before</th><th class="r">After</th><th class="r">Saved</th><th class="r">Avg score</th><th class="r">Time</th><th>Top encoder</th></tr>${
    h.slice().reverse().map((b) => {
      const top = Object.entries(b.wins || {}).sort((x, y) => y[1] - x[1])[0];
      const p = pct(b.before, b.after);
      return `<tr><td>${esc(new Date(b.date).toLocaleString())}</td><td class="r">${b.count}</td><td class="r">${fmtBytes(b.before)}</td><td class="r">${fmtBytes(b.after)}</td><td class="r saved${p < 0 ? ' up' : ''}">${fmtPct(p)}</td><td class="r">${b.avgScore != null ? b.avgScore.toFixed(1) : '—'}</td><td class="r">${fmtTime(b.ms)}</td><td>${top ? esc(top[0]) : ''}</td></tr>`;
    }).join('')}</table>` : '<div style="padding:12px" class="hint">No batches yet.</div>';
}
$('histBtn').onclick = () => { const h = $('history'); h.hidden = !h.hidden; $('histBtn').textContent = h.hidden ? 'Batch history ▾' : 'Batch history ▴'; paintHistory(); };
$('resetAll').onclick = () => {
  if (!confirm('Reset all-time statistics and batch history?')) return;
  allTime = { images: 0, before: 0, after: 0, batches: 0, history: [] };
  lastCounted = null;
  saveAll(); paintStats(); paintHistory();
};

function finishBatch(undoable) {
  batch.ended = Date.now();
  const st = batchStats(batch.idxs);
  if (st.count) {
    allTime.images += st.count; allTime.before += st.before; allTime.after += st.after; allTime.batches += 1;
    allTime.history.push({ date: batch.started, count: st.count, before: st.before, after: st.after, avgScore: st.avgScore, ms: batch.ended - batch.started, wins: st.wins });
    if (allTime.history.length > 200) allTime.history = allTime.history.slice(-200);
    saveAll();
    lastCounted = undoable ? { when: batch.started, count: st.count, before: st.before, after: st.after } : null;
  }
  if (undoable) lastBatchWhen = batch.started;
  paintStats(); if (!$('history').hidden) paintHistory();
}

// ---------------- run ----------------
$('start').onclick = async () => {
  if (running || single.busy) return;
  const todo = files.map((f, i) => ({ f, i })).filter(({ f }) => f.status !== 'done');
  if (!todo.length) return;
  const anyFmt = Object.values(S.formats).some(Boolean);
  if (S.mode === 'smart' && !anyFmt && todo.some(({ f }) => !f.path.toLowerCase().endsWith('.png'))) { alert('Enable at least one encoder.'); return; }
  running = true; $('cancel').hidden = false; $('cancel').disabled = false; $('undo').hidden = true;
  const opts = { ...S, formats: { ...S.formats } };
  const isOverwrite = opts.outputMode === 'overwrite';
  todo.forEach(({ f }) => { f.status = 'queued'; f.result = null; f.stage = ''; f.overwritten = isOverwrite; });
  render();
  const map = todo.map(({ i }) => i);
  pending = map;
  batch = { idxs: map.slice(), started: Date.now(), ended: null };
  paintStats();
  let batchRes = null;
  try {
    batchRes = await API.compress({ files: todo.map(({ f }) => ({ path: f.path, size: f.size, rel: f.rel || '' })), opts, outRoot });
  } finally {
    running = false; $('cancel').hidden = true; $('cancel').disabled = false;
    files.forEach((f) => { if (f.status === 'working') f.status = 'queued'; });
    finishBatch(batchRes && batchRes.undoable);
    render();
    refreshUndo();
  }
};

// ---------------- undo last batch ----------------
async function refreshUndo() {
  const u = await API.undoInfo();
  $('undo').hidden = !u || running;
  if (u) $('undo').title = `Put everything back as it was before the batch of ${new Date(u.when).toLocaleString()} (${u.outputs + u.replaced} files)`;
}
$('undo').onclick = async () => {
  if (running) return;
  const u = await API.undoInfo(); if (!u) return refreshUndo();
  const what = [u.replaced ? `${u.replaced} original(s) restored from the Recycle Bin, optimized versions removed` : '', u.outputs ? `${u.outputs} output file(s) moved to the Recycle Bin` : ''].filter(Boolean).join('\n');
  if (!confirm(`Undo the batch of ${new Date(u.when).toLocaleString()}?\n\n${what}`)) return;
  $('undo').disabled = true;
  let r;
  try { r = await API.undoLast(); } finally { $('undo').disabled = false; }
  if (!r || !r.ok) { alert((r && r.error) || 'Undo failed.'); return refreshUndo(); }
  // rows of that batch that were actually undone can be optimized again; keep failed rows intact
  const isOurBatch = lastBatchWhen == null || Math.abs(u.when - lastBatchWhen) < 10000;
  if (isOurBatch) {
    const failedSet = new Set((r.failed || []).map((x) => String(x.file || '').toLowerCase()));
    files.forEach((f) => {
      if (f.status !== 'done') return;
      const pKey = f.path.toLowerCase();
      const dKey = f.result && f.result.dest ? f.result.dest.toLowerCase() : '';
      if (failedSet.has(pKey) || (dKey && failedSet.has(dKey))) return;
      f.status = 'queued'; f.result = null; f.overwritten = false;
    });
    if (!r.failed.length) batch = null;
  }
  if (!r.failed.length && u && lastCounted && Math.abs(u.when - lastCounted.when) < 10000) {
    allTime.images = Math.max(0, allTime.images - lastCounted.count);
    allTime.before = Math.max(0, allTime.before - lastCounted.before);
    allTime.after = Math.max(0, allTime.after - lastCounted.after);
    allTime.batches = Math.max(0, allTime.batches - 1);
    if (allTime.history.length && allTime.history[allTime.history.length - 1].date === lastCounted.when) allTime.history.pop();
    lastCounted = null;
    saveAll();
  }
  render(); paintStats(); if (!$('history').hidden) paintHistory();
  alert(`Undo finished.\n${r.restored} original(s) restored, ${r.removed} output file(s) removed.` + (r.failed.length ? `\n\n${r.failed.length} could not be undone (their current files were left alone):\n` + r.failed.slice(0, 8).map((x) => `${baseName(x.file)}: ${x.error}`).join('\n') : ''));
  refreshUndo();
};
refreshUndo();
let pending = [];
API.onProgress((d) => {
  const i = pending[d.idx]; const f = files[i]; if (!f) return;
  f.status = d.status;
  if (d.status === 'working') f.stage = d.stage;
  else f.result = d;
  renderRow(i);
});
$('cancel').onclick = () => { $('cancel').disabled = true; API.cancel(); };

// ---------------- compare ----------------
let zoom = false, pos = 50;
function openCompare(f) {
  $('cmpTitle').textContent = `${baseName(f.path)} — ${fmtBytes(f.size)} → ${fmtBytes(f.result.newSize)}${f.result.winner ? ` (${f.result.winner.label})` : ''}`;
  $('cmpBase').onload = layoutCmp;
  $('cmpBase').src = fileUrl(f.result.dest);
  $('cmpTop').src = fileUrl(f.path);
  $('cmp').hidden = false; zoom = false; $('cmpStage').classList.remove('zoom'); $('cmpZoom').textContent = '100%';
  pos = 50; layoutCmp();
}
function closeCompare() {
  $('cmp').hidden = true; $('cmpBase').src = ''; $('cmpTop').src = '';
}
function layoutCmp() {
  const base = $('cmpBase');
  const w = base.getBoundingClientRect().width, h = base.getBoundingClientRect().height;
  const top = $('cmpTop'); top.style.width = w + 'px'; top.style.height = h + 'px';
  $('cmpClip').style.width = pos + '%'; $('cmpLine').style.left = pos + '%';
}
$('cmpStage').addEventListener('mousemove', (e) => {
  const rc = $('cmpInner').getBoundingClientRect(); if (!rc.width) return;
  pos = Math.max(0, Math.min(100, ((e.clientX - rc.left) / rc.width) * 100));
  $('cmpClip').style.width = pos + '%'; $('cmpLine').style.left = pos + '%';
});
$('cmpZoom').onclick = () => {
  zoom = !zoom; $('cmpStage').classList.toggle('zoom', zoom); $('cmpZoom').textContent = zoom ? 'Fit' : '100%';
  requestAnimationFrame(layoutCmp);
};
$('cmpClose').onclick = closeCompare;
window.addEventListener('resize', () => { if (!$('cmp').hidden) layoutCmp(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeCompare(); $('detail').hidden = true; } });

// ---------------- single image ----------------
const single = { file: null, id: null, res: null, sel: null, busy: false, saving: false, replaced: false, zoom: false, pos: 50 };
function syncSingleButtons() {
  const locked = running || single.busy || single.saving;
  const hasSel = !!(single.sel && single.res && single.res.ok);
  $('sOpen').disabled = locked;
  $('sRerun').disabled = locked || !single.file;
  $('sSaveAs').disabled = locked || !hasSel;
  $('sSave').disabled = locked || !hasSel || single.replaced;
}
async function singleLoad(paths) {
  if (running || single.busy) return;
  const list = await API.expand(paths);
  if (running || single.busy) return;
  if (!list.length) { alert('Drop a JPG, HEIC or PNG image.'); return; }
  single.file = list[0];
  singleAnalyze();
}
dropZone($('singleView'), singleLoad);
$('sOpen').onclick = async () => { if (running || single.busy) return; const l = await API.pickFiles(); if (!running && !single.busy && l.length) { single.file = l[0]; singleAnalyze(); } };
$('sRerun').onclick = () => singleAnalyze();

async function singleAnalyze() {
  if (!single.file || running || single.busy) return;
  if (S.mode === 'smart' && !Object.values(S.formats).some(Boolean) && !single.file.path.toLowerCase().endsWith('.png')) { alert('Enable at least one encoder.'); return; }
  single.busy = true;
  single.sel = null;
  single.replaced = false;
  $('sDrop').hidden = true; $('sWork').hidden = false; $('sBusy').hidden = false;
  $('sStageTxt').textContent = 'Analyzing…';
  $('sRightTag').textContent = 'Result ▶';
  $('sName').textContent = baseName(single.file.path);
  $('sOrigSize').textContent = fmtBytes(single.file.size);
  $('sTargetInfo').textContent = S.mode === 'smart' ? `target ${S.target}` : 'lossless only';
  syncSingleButtons();
  $('start').disabled = true;
  $('sList').innerHTML = ''; $('sErr').textContent = '';
  const started = Date.now();
  let res;
  try {
    res = await API.analyze({ file: single.file, opts: { ...S, formats: { ...S.formats } }, prevId: single.id });
  } catch (e) {
    res = { ok: false, id: single.id, error: String(e && e.message || e) };
  } finally {
    single.busy = false; $('sBusy').hidden = true;
    syncSingleButtons();
    $('start').disabled = !files.length || running;
  }
  single.id = res.id; single.res = res;
  const fallbackOrig = res.original ? fileUrl(res.original) : (!/\.hei[cf]$/i.test(single.file.path) ? fileUrl(single.file.path) : '');
  $('sTop').src = fallbackOrig;
  if (!res.ok || !res.candidates || !res.candidates.length) {
    $('sErr').textContent = res.error || (res.errors || []).join('\n') || 'No result.';
    $('sBase').onload = sLayout;
    $('sBase').src = fallbackOrig;
    return;
  }
  $('sTargetInfo').textContent += ` · ${fmtTime(Date.now() - started)}`;
  $('sErr').textContent = (res.errors || []).join('\n');
  singleSelect(res.winnerKey || res.candidates[0].key);
}
API.onAnalyzeProgress((d) => { if (single.busy) $('sStageTxt').textContent = 'Analyzing… ' + d.stage; });

function singleSelect(key) {
  const res = single.res;
  if (!res || !res.candidates) return;
  const c = res.candidates.find((x) => x.key === key);
  if (!c) return;
  single.sel = key;
  const orig = single.file.size;
  const max = Math.max(orig, ...res.candidates.map((x) => x.size));
  $('sList').innerHTML = res.candidates.map((x) => {
    const p = orig > 0 ? Math.round((1 - x.size / orig) * 100) : 0;
    return `<div class="res ${x.key === key ? 'sel' : ''} ${x.belowTarget ? 'miss' : ''}" data-k="${esc(x.key)}">
      <div class="n">${esc(x.label)}${x.key === res.winnerKey ? '<span class="star" title="Automatic pick">★</span>' : ''}</div>
      <div class="sz">${fmtBytes(x.size)}</div>
      <div class="meta">${esc(x.setting)} · score ${x.score != null ? x.score.toFixed(1) : '—'}${x.belowTarget ? ' · below target' : ''}${x.preview ? '' : ' · no preview'}</div>
      <div class="pct ${p < 0 ? 'up' : ''}">${fmtPct(p)}</div>
      <div class="barw"><div style="width:${max > 0 ? (x.size / max) * 100 : 0}%"></div></div>
    </div>`;
  }).join('');
  $('sRightTag').textContent = `${c.label} ▶`;
  $('sBase').onload = sLayout;
  $('sBase').src = c.preview ? fileUrl(c.preview) : (res.original ? fileUrl(res.original) : fileUrl(single.file.path));
  syncSingleButtons();
}
$('sList').addEventListener('click', (e) => { const r = e.target.closest('.res'); if (r) singleSelect(r.dataset.k); });

function sLayout() {
  const rc = $('sBase').getBoundingClientRect();
  $('sTop').style.width = rc.width + 'px'; $('sTop').style.height = rc.height + 'px';
  $('sClip').style.width = single.pos + '%'; $('sLine').style.left = single.pos + '%';
}
$('sStage').addEventListener('mousemove', (e) => {
  const rc = $('sInner').getBoundingClientRect(); if (!rc.width) return;
  single.pos = Math.max(0, Math.min(100, ((e.clientX - rc.left) / rc.width) * 100));
  $('sClip').style.width = single.pos + '%'; $('sLine').style.left = single.pos + '%';
});
$('sZoom').onclick = () => {
  single.zoom = !single.zoom; $('sStage').classList.toggle('zoom', single.zoom); $('sZoom').textContent = single.zoom ? 'Fit' : '100%';
  requestAnimationFrame(sLayout);
};
window.addEventListener('resize', () => { if (tab === 'single') sLayout(); });

async function singleSave(mode) {
  if (!single.sel || running || single.busy || single.saving) return;
  if (mode === 'auto' && single.replaced) return;
  if (mode === 'auto' && S.outputMode === 'overwrite' && !confirm('Replace the original? It will be moved to the Recycle Bin.')) return;
  single.saving = true;
  syncSingleButtons();
  let r;
  try {
    r = await API.saveCandidate({ id: single.id, key: single.sel, mode, opts: { ...S, formats: { ...S.formats } }, outRoot });
  } finally {
    single.saving = false;
    syncSingleButtons();
  }
  if (!r || r.cancelled) return;
  if (!r.ok) { alert(r.error); return; }
  if (mode === 'auto' && S.outputMode === 'overwrite') { single.replaced = true; syncSingleButtons(); }
  const c = single.res && single.res.candidates.find((x) => x.key === single.sel);
  if (c) {
    allTime.images += 1; allTime.before += single.file.size; allTime.after += c.size; saveAll(); paintStats();
  }
  API.reveal(r.dest);
}
$('sSave').onclick = () => singleSave('auto');
$('sSaveAs').onclick = () => singleSave('saveas');

render();

// Folded "Encoders & formats": show the selection on the fold line.
(() => {
  const names = { jpegli: 'Jpegli', mozjpeg: 'MozJPEG', webp: 'WebP', avif: 'AVIF', jxl: 'JPEG XL' };
  const paint = () => { const on = [...document.querySelectorAll('[data-fmt]')].filter((c) => c.checked).map((c) => names[c.dataset.fmt] || c.dataset.fmt); $('fmtSum').textContent = on.length ? on.join(', ') : 'none'; };
  $('fmtBox').addEventListener('change', paint); $('fmtBox').addEventListener('click', () => setTimeout(paint, 0)); paint();
})();
