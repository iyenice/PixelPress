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
  resize: { mode: 'none', value: 2048 }, metadata: 'all',
};
const RESIZE_MODES = ['none', 'long', 'width', 'height', 'percent', 'mp'];
const RESIZE_DEF = { long: 2048, width: 1920, height: 1080, percent: 50, mp: 12 };
const META_MODES = ['all', 'no-location', 'none'];
function normResize(r) {
  const mode = pickEnum(r && r.mode, RESIZE_MODES, 'none');
  let value = Number(r && r.value);
  if (!Number.isFinite(value) || value <= 0) value = RESIZE_DEF[mode] || 2048;
  if (mode === 'percent') value = Math.max(1, Math.min(99, Math.round(value)));
  else if (mode === 'mp') value = Math.max(0.1, Math.min(400, Math.round(value * 10) / 10));
  else value = Math.max(16, Math.min(100000, Math.round(value)));
  return { mode, value };
}
const VALID_MODES = ['smart', 'lossless'];
const VALID_SPEEDS = ['instant', 'fast', 'balanced', 'max'];
const FMT_KEYS = ['jpegli', 'mozjpeg', 'webp', 'avif', 'jxl'];
const FMT_NAMES = { jpegli: 'Jpegli', mozjpeg: 'MozJPEG', webp: 'WebP', avif: 'AVIF', jxl: 'JPEG XL' };
const normProg = (v) => (v === 0 || v === 1 || v === 2 ? v : v === '0' || v === '1' || v === '2' ? Number(v) : 'auto');
const clampInt = (v, lo, hi, fb) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : fb;
};
const toBool = (v, fb) => (typeof v === 'boolean' ? v : fb);
const pickEnum = (v, list, fb) => (list.includes(v) ? v : fb);

function sanitizeSettings(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawFmt = r.formats && typeof r.formats === 'object' && !Array.isArray(r.formats) ? r.formats : {};
  const formats = {};
  for (const k of FMT_KEYS) formats[k] = toBool(rawFmt[k], defaults.formats[k]);
  const out = {
    mode: pickEnum(r.mode, VALID_MODES, defaults.mode),
    speed: pickEnum(r.speed, VALID_SPEEDS, defaults.speed),
    target: clampInt(r.target, 60, 95, defaults.target),
    formats,
    compatMargin: clampInt(r.compatMargin, 0, 40, defaults.compatMargin),
    pngLossy: toBool(r.pngLossy, defaults.pngLossy),
    heicAlwaysConvert: toBool(r.heicAlwaysConvert, defaults.heicAlwaysConvert),
    autoRotate: toBool(r.autoRotate, defaults.autoRotate),
    outputMode: r.outputMode === 'overwrite' ? 'overwrite' : 'sub',
    progressive: toBool(r.progressive, defaults.progressive),
    progressiveLevel: normProg(r.progressiveLevel),
    chroma444: toBool(r.chroma444, defaults.chroma444),
    keepDates: toBool(r.keepDates, defaults.keepDates),
    threads: clampInt(r.threads, 1, 64, defaults.threads),
    avifSpeed: clampInt(r.avifSpeed, 0, 10, defaults.avifSpeed),
    oxipngLevel: clampInt(r.oxipngLevel, 1, 6, defaults.oxipngLevel),
    minSavings: clampInt(r.minSavings, 0, 20, defaults.minSavings),
    skipBelowQuality: clampInt(r.skipBelowQuality, 0, 90, defaults.skipBelowQuality),
    resize: normResize(r.resize),
    metadata: pickEnum(r.metadata, META_MODES, defaults.metadata),
  };
  if (typeof r.preset === 'string') out.preset = r.preset.slice(0, 40);
  if (r.threadsAuto === true) out.threadsAuto = true;
  return out;
}

let S;
try { S = sanitizeSettings(JSON.parse(localStorage.getItem(LS) || '{}')); } catch { S = sanitizeSettings(null); }
const save = () => { try { localStorage.setItem(LS, JSON.stringify(S)); } catch {} };

function seg(id, key, allowed, onChange) {
  const el = $(id);
  const paint = () => el.querySelectorAll('button').forEach((b) => {
    const on = b.dataset.v === String(S[key]);
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (allowed && !allowed.includes(b.dataset.v)) return;
    S[key] = b.dataset.v; paint(); save(); onChange && onChange();
  });
  paint();
}
function slider(id, key, valId, fmt = (v) => v) {
  const el = $(id);
  const lo = Number(el.min), hi = Number(el.max);
  el.value = S[key]; $(valId).textContent = fmt(S[key]);
  el.addEventListener('input', () => {
    const curLo = Number(el.min), curHi = Number(el.max);
    const v = Number(el.value);
    if (!Number.isFinite(v)) return;
    S[key] = Number.isFinite(curLo) && Number.isFinite(curHi) ? Math.max(curLo, Math.min(curHi, v)) : Math.max(lo, Math.min(hi, v));
    $(valId).textContent = fmt(S[key]);
    save();
    paintPresets();
  });
}
function check(id, key, onChange) {
  const el = $(id); el.checked = !!S[key];
  el.addEventListener('change', () => { S[key] = !!el.checked; save(); onChange && onChange(); });
}

seg('modeSeg', 'mode', VALID_MODES, paintMode);
const SPEED_NOTES = {
  instant: 'Like JPEGmini: one fast Jpegli pass at a measured setting, no quality checks. Under a second per photo.',
  fast: 'Jpegli only, up to 3 attempts per photo, no final Butteraugli check.',
  balanced: 'Jpegli and MozJPEG compete; one final Butteraugli check on the riskiest areas.',
  max: 'Every enabled encoder, finer search, final Butteraugli check. Slowest.',
};
seg('speedSeg', 'speed', VALID_SPEEDS, () => { $('speedNote').textContent = SPEED_NOTES[S.speed] || ''; });
$('speedNote').textContent = SPEED_NOTES[S.speed] || '';
function paintMode() { $('smartBox').hidden = S.mode !== 'smart'; $('losslessNote').hidden = S.mode === 'smart'; }
paintMode();

slider('target', 'target', 'targetVal');
function paintPresets() {
  $('targetPresets').querySelectorAll('button').forEach((b) => {
    const on = Number(b.dataset.v) === S.target;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
}
$('targetPresets').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.target = clampInt(b.dataset.v, 60, 95, defaults.target);
  $('target').value = S.target; $('targetVal').textContent = S.target; save(); paintPresets();
});
paintPresets();

function paintFmtSum() {
  const on = FMT_KEYS.filter((k) => S.formats[k]).map((k) => FMT_NAMES[k] || k);
  $('fmtSum').textContent = on.length ? on.join(', ') : 'none';
}
document.querySelectorAll('[data-fmt]').forEach((cb) => {
  const k = cb.dataset.fmt;
  cb.checked = !!S.formats[k];
  cb.addEventListener('change', () => { S.formats[k] = !!cb.checked; save(); paintFmtSum(); });
});
const FMT_PRESETS = {
  compat: { jpegli: true, mozjpeg: true, webp: false, avif: false, jxl: false },
  web: { jpegli: true, mozjpeg: false, webp: true, avif: true, jxl: false },
  all: { jpegli: true, mozjpeg: true, webp: true, avif: true, jxl: true },
};
$('fmtPresets').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const preset = FMT_PRESETS[b.dataset.p]; if (!preset) return;
  S.formats = { ...preset }; save();
  document.querySelectorAll('[data-fmt]').forEach((cb) => (cb.checked = !!S.formats[cb.dataset.fmt]));
  paintFmtSum();
});
paintFmtSum();

slider('margin', 'compatMargin', 'marginVal', (v) => v + '%');
check('pngLossy', 'pngLossy');
check('heicAlwaysConvert', 'heicAlwaysConvert');

// ---------------- resize & metadata ----------------
const RZ_UNIT = { long: 'px', width: 'px', height: 'px', percent: '%', mp: 'MP' };
function paintRz() {
  const r = S.resize, off = r.mode === 'none';
  $('resizeMode').value = r.mode;
  $('resizeValue').disabled = off;
  $('resizeValue').step = r.mode === 'mp' ? '0.1' : '1';
  if (document.activeElement !== $('resizeValue')) $('resizeValue').value = off ? '' : r.value;
  const rzTxt = off ? '' : (r.mode === 'long' ? `long edge ${r.value} px` : r.mode === 'width' ? `width ${r.value} px` : r.mode === 'height' ? `height ${r.value} px` : r.mode === 'percent' ? `${r.value} %` : `${r.value} MP`);
  const mdTxt = S.metadata === 'no-location' ? 'no location' : S.metadata === 'none' ? 'no metadata' : '';
  $('rzSum').textContent = [rzTxt, mdTxt].filter(Boolean).join(' · ') || 'off';
  $('metadata').value = S.metadata;
  const notes = [];
  if (!off) notes.push('Resized photos are always written, also when they are already small files. PNG files are not resized.');
  if (S.metadata === 'none') notes.push('Removes camera data, dates inside the file, location, captions and the HDR layer. The colour profile stays.');
  if (S.metadata === 'no-location') notes.push('Removes GPS position and place names; everything else stays. Data stored after the image (motion photo) is dropped from photos that had a location.');
  $('rzNote').textContent = notes.join(' ');
}
$('resizeMode').addEventListener('change', () => {
  const mode = pickEnum($('resizeMode').value, RESIZE_MODES, 'none');
  S.resize = normResize({ mode, value: mode === S.resize.mode ? S.resize.value : RESIZE_DEF[mode] });
  save(); paintRz();
});
$('resizeValue').addEventListener('input', () => {
  const v = Number($('resizeValue').value);
  if (!Number.isFinite(v) || v <= 0) return;
  S.resize = normResize({ mode: S.resize.mode, value: v }); save(); paintRz();
});
$('resizeValue').addEventListener('blur', paintRz);
$('metadata').addEventListener('change', () => { S.metadata = pickEnum($('metadata').value, META_MODES, 'all'); save(); paintRz(); });
paintRz();
const progSel = $('progressiveLevel');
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
  const cores = Math.max(1, Math.round(Number(n) || 4));
  const max = Math.max(2, cores);
  $('threads').max = max;
  // One photo uses one core, so the default is one job per core (the memory budget still limits
  // big photos). Set once; after that the slider is the user's.
  if (!S.threadsAuto) { S.threads = Math.max(1, Math.min(cores, 16)); S.threadsAuto = true; save(); }
  else {
    const clamped = Math.max(1, Math.min(max, Number(S.threads) || 1));
    if (clamped !== S.threads) { S.threads = clamped; save(); }
  }
  $('threads').value = S.threads;
  $('threadsVal').textContent = S.threads;
}).catch(() => {});

// ---------------- saved presets ----------------
// A preset is a named copy of the settings that decide what comes out (not where it is saved
// and not how many jobs run).
const PRESET_LS = 'pixelpress.presets.v1';
const PRESET_KEYS = ['mode', 'speed', 'target', 'formats', 'compatMargin', 'pngLossy', 'heicAlwaysConvert', 'autoRotate', 'progressive',
  'progressiveLevel', 'chroma444', 'keepDates', 'minSavings', 'skipBelowQuality', 'resize', 'metadata'];
const DEFAULT_PRESET = 'Default';
const presetOf = (src) => { const o = {}; for (const k of PRESET_KEYS) o[k] = JSON.parse(JSON.stringify(src[k])); return o; };
function loadUserPresets() {
  try {
    const raw = JSON.parse(localStorage.getItem(PRESET_LS) || '{}');
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [name, v] of Object.entries(raw).slice(0, 50)) {
        const n = String(name).slice(0, 40).trim();
        if (n && n !== DEFAULT_PRESET) out[n] = presetOf(sanitizeSettings(v));
      }
    }
    return out;
  } catch { return {}; }
}
let userPresets = loadUserPresets();
const savePresets = () => { try { localStorage.setItem(PRESET_LS, JSON.stringify(userPresets)); } catch {} };
const presetByName = (name) => (name === DEFAULT_PRESET ? presetOf(defaults) : userPresets[name] || null);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function paintPresetBox() {
  const sel = $('preset');
  const names = [DEFAULT_PRESET, ...Object.keys(userPresets).sort((a, b) => a.localeCompare(b))];
  const cur = names.includes(S.preset) ? S.preset : '';
  const escO = (t) => String(t).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  sel.innerHTML = (cur ? '' : '<option value="">Custom (not saved)</option>') + names.map((n) => `<option value="${escO(n)}">${escO(n)}</option>`).join('');
  sel.value = cur;
  $('presetDel').disabled = !cur || cur === DEFAULT_PRESET;
  const p = cur ? presetByName(cur) : null;
  const changed = p && !sameJson(p, presetOf(S));
  $('presetSum').textContent = cur ? cur + (changed ? ' (changed)' : '') : 'custom';
}
/** Put a preset into S and into every control, through the controls' own handlers. */
function applyPreset(name) {
  const p = presetByName(name); if (!p) return;
  const next = sanitizeSettings({ ...S, ...p });
  const click = (segId, v) => { const b = $(segId).querySelector(`button[data-v="${v}"]`); if (b) b.click(); };
  const setCheck = (id, v) => { const el = $(id); if (el.checked !== !!v) { el.checked = !!v; el.dispatchEvent(new Event('change', { bubbles: true })); } };
  const setSlider = (id, v) => { const el = $(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
  click('modeSeg', next.mode); click('speedSeg', next.speed);
  setSlider('target', next.target);
  document.querySelectorAll('[data-fmt]').forEach((cb) => { const v = !!next.formats[cb.dataset.fmt]; if (cb.checked !== v) { cb.checked = v; cb.dispatchEvent(new Event('change', { bubbles: true })); } });
  setSlider('margin', next.compatMargin);
  setCheck('pngLossy', next.pngLossy); setCheck('heicAlwaysConvert', next.heicAlwaysConvert); setCheck('autoRotate', next.autoRotate);
  setCheck('progressive', next.progressive); setCheck('chroma444', next.chroma444); setCheck('keepDates', next.keepDates);
  $('progressiveLevel').value = String(next.progressiveLevel); $('progressiveLevel').dispatchEvent(new Event('change', { bubbles: true }));
  setSlider('minSavings', next.minSavings); setSlider('skipBelowQuality', next.skipBelowQuality);
  S.resize = next.resize; S.metadata = next.metadata; paintRz();
  S.preset = name; save(); paintPresetBox();
}
$('preset').addEventListener('change', () => { const n = $('preset').value; if (n) applyPreset(n); });
$('presetSave').addEventListener('click', () => {
  const name = ($('presetName').value || '').trim().slice(0, 40) || (S.preset && S.preset !== DEFAULT_PRESET ? S.preset : '');
  if (!name) { $('presetName').focus(); return; }
  if (name === DEFAULT_PRESET) { alert('"Default" is built in. Choose another name.'); return; }
  if (userPresets[name] && name !== S.preset && !confirm(`Replace the preset "${name}"?`)) return;
  userPresets[name] = presetOf(S); savePresets();
  S.preset = name; save(); $('presetName').value = ''; paintPresetBox();
});
$('presetDel').addEventListener('click', () => {
  const n = $('preset').value;
  if (!n || n === DEFAULT_PRESET || !userPresets[n]) return;
  if (!confirm(`Delete the preset "${n}"?`)) return;
  delete userPresets[n]; savePresets();
  delete S.preset; save(); paintPresetBox();
});
// keep the "(changed)" mark current whenever any setting control is used
for (const ev of ['change', 'input', 'click']) document.addEventListener(ev, () => setTimeout(paintPresetBox, 0));
paintPresetBox();

const outSel = $('outputMode');
outSel.value = S.outputMode === 'overwrite' ? 'overwrite' : 'sub';
S.outputMode = outSel.value;
async function pickOutputFolder() {
  try {
    const p = await API.pickOutput();
    if (typeof p === 'string' && p) { outRoot = p; $('outFolder').textContent = '→ ' + p; return true; }
  } catch {}
  return false;
}
outSel.addEventListener('change', async () => {
  if (outSel.value === 'folder') {
    if (!(await pickOutputFolder())) { outSel.value = S.outputMode; return; }
    $('outFolder').hidden = false;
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
$('outFolder').addEventListener('click', pickOutputFolder);
$('outFolder').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickOutputFolder(); }
});

// ---------------- list ----------------
const fmtBytes = (n) => {
  if (n == null || !Number.isFinite(n)) return '';
  const sign = n < 0 ? '−' : '';
  const a = Math.abs(n);
  if (a < 1024) return sign + a + ' B';
  if (a < 1024 * 1024) return sign + (a / 1024).toFixed(1) + ' KB';
  return sign + (a / 1024 / 1024).toFixed(2) + ' MB';
};
const fmtPct = (p) => (!Number.isFinite(p) ? '0%' : p > 0 ? '−' + p + '%' : p < 0 ? '+' + (-p) + '%' : '0%');
const fmtScore = (s) => (s != null && Number.isFinite(s) ? s.toFixed(1) : '');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const baseName = (p) => String(p || '').split(/[\\/]/).pop();
const dirName = (p) => String(p || '').split(/[\\/]/).slice(0, -1).join('\\');
const fileUrl = (p) => {
  if (!p || typeof p !== 'string') return '';
  const norm = p.replace(/\\/g, '/');
  const prefix = norm.startsWith('//') ? 'file:' : norm.startsWith('/') ? 'file://' : 'file:///';
  return prefix + encodeURI(norm).replace(/#/g, '%23').replace(/\?/g, '%3F');
};

function addFiles(list) {
  if (running || !Array.isArray(list) || !list.length) return;
  const seen = new Set(files.map((f) => f.path.toLowerCase()));
  let added = 0;
  for (const f of list) {
    if (!f || typeof f.path !== 'string' || !f.path) continue;
    const key = f.path.toLowerCase();
    if (!seen.has(key)) {
      files.push({ ...f, size: Math.max(0, Number(f.size) || 0), status: 'queued' });
      seen.add(key);
      added++;
    }
  }
  if (!added) return;
  if (batch && batch.ended) batch = null;
  render();
}

function qClass(s) { return s == null || !Number.isFinite(s) ? '' : s >= 85 ? 'q-hi' : s >= 70 ? 'q-mid' : 'q-lo'; }

function rowHtml(f, i) {
  const r = f.result || {};
  const saved = r.ok && !r.keptOriginal && f.size > 0 && Number.isFinite(r.newSize) ? Math.round((1 - r.newSize / f.size) * 100) : null;
  let status;
  if (f.status === 'working') status = `<span class="pill working">working</span> <span class="stage">${esc(f.stage || '')}</span>`;
  else if (f.status === 'done') status = r.keptOriginal ? '<span class="pill kept">already optimal</span>' : '<span class="pill done">done</span>';
  else if (f.status === 'error') status = `<span class="pill error" title="${esc(r.error || '')}">error</span>`;
  else status = '<span class="pill">queued</span>';
  const w = r.winner;
  const winner = w ? `<span class="win">${esc(w.label)}<small>${esc(w.setting)}</small></span>` : (r.ok ? '<span class="win"><small>original kept</small></span>' : '');
  const canCompare = r.ok && !r.keptOriginal && !f.overwritten && r.dest && r.dest.toLowerCase() !== f.path.toLowerCase() && /\.(jpe?g|png|webp|avif)$/i.test(r.dest) && !/\.(hei[cf]|tiff?)$/i.test(f.path);
  const hasDetail = (r.candidates && r.candidates.length) || (r.errors && r.errors.length);
  return `<tr data-i="${i}">
    <td><div class="fname">${esc(baseName(f.path))}</div><div class="fdir">${esc(dirName(f.path))}</div></td>
    <td class="r">${fmtBytes(f.size)}</td>
    <td class="r">${r.ok ? fmtBytes(r.newSize) : ''}</td>
    <td class="r">${saved != null ? `<span class="saved${saved < 0 ? ' up' : ''}">${fmtPct(saved)}</span>` : ''}</td>
    <td>${winner}</td>
    <td class="r ${qClass(w && w.score)}">${fmtScore(w && w.score)}</td>
    <td>${status}</td>
    <td><div class="act">
      ${hasDetail ? '<button type="button" data-a="detail" title="All encoder results" aria-label="Encoder details">ⓘ</button>' : ''}
      ${canCompare ? '<button type="button" data-a="cmp" title="Compare">Compare</button>' : ''}
      ${r.ok && r.dest ? '<button type="button" data-a="reveal" title="Show in folder" aria-label="Show in folder">📁</button>' : ''}
      ${!running && f.status !== 'working' ? '<button type="button" data-a="rm" title="Remove" aria-label="Remove file">✕</button>' : ''}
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
  if (!files[i]) return;
  const tr = $('rows').querySelector(`tr[data-i="${i}"]`);
  if (tr) tr.outerHTML = rowHtml(files[i], i); else render();
  stats();
}
function stats() {
  const done = files.filter((f) => f.status === 'done' || f.status === 'error').length;
  const okFiles = files.filter((f) => f.result && f.result.ok);
  const before = okFiles.reduce((a, f) => a + f.size, 0);
  const after = okFiles.reduce((a, f) => a + (Number(f.result.newSize) || 0), 0);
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

let detailAnchor = null;
function hideDetail(restoreFocus = false) {
  const d = $('detail');
  if (d.hidden) return;
  d.hidden = true;
  if (restoreFocus && detailAnchor && detailAnchor.isConnected) {
    try { detailAnchor.focus(); } catch {}
  }
  detailAnchor = null;
}

$('rows').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const tr = b.closest('tr'); if (!tr) return;
  const i = Number(tr.dataset.i); const f = files[i];
  if (!f) return;
  if (b.dataset.a === 'reveal' && f.result && f.result.dest) API.reveal(f.result.dest).catch(() => {});
  if (b.dataset.a === 'rm') {
    if (running) return;
    hideDetail();
    files.splice(i, 1);
    if (!files.length) batch = null;
    else if (batch) batch.idxs = batch.idxs.filter((x) => x !== i).map((x) => (x > i ? x - 1 : x));
    render();
  }
  if (b.dataset.a === 'cmp') openCompare(f, b);
  if (b.dataset.a === 'detail') showDetail(f, b);
});
$('rows').addEventListener('dblclick', (e) => {
  const tr = e.target.closest('tr'); if (!tr) return;
  const f = files[Number(tr.dataset.i)];
  if (f && f.result && f.result.ok && f.result.dest) API.open(f.result.dest).catch(() => {});
});

function showDetail(f, anchor) {
  if (!f || !f.result) return;
  const r = f.result, d = $('detail');
  const wl = r.winner && r.winner.label;
  const rows = (r.candidates || []).map((c) => {
    const cls = c.label === wl ? 'w' : c.belowTarget ? 'm' : '';
    return `<tr class="${cls}"><td>${esc(c.label)}</td><td>${esc(c.setting)}</td><td class="r">${fmtBytes(c.size)}</td><td class="r">${fmtScore(c.score)}</td></tr>`;
  }).join('');
  const errs = (r.errors || []).length ? `<div class="err">${r.errors.map(esc).join('<br>')}</div>` : '';
  d.innerHTML = (rows ? `<table><tr><td><b>Encoder</b></td><td><b>Setting</b></td><td class="r"><b>Size</b></td><td class="r"><b>Score</b></td></tr>${rows}</table>` : '') + errs;
  d.hidden = false;
  detailAnchor = anchor || null;
  const rc = anchor.getBoundingClientRect();
  const maxTop = Math.max(10, window.innerHeight - d.offsetHeight - 10);
  const maxLeft = Math.max(10, window.innerWidth - d.offsetWidth - 10);
  d.style.top = Math.max(10, Math.min(rc.bottom + 6, maxTop)) + 'px';
  d.style.left = Math.max(10, Math.min(rc.right - d.offsetWidth, maxLeft)) + 'px';
}
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#detail') && !e.target.closest('[data-a="detail"]')) hideDetail(); });

// ---------------- input ----------------
$('addFiles').onclick = async () => { if (!running) { try { addFiles(await API.pickFiles()); } catch {} } };
$('addFolder').onclick = async () => { if (!running) { try { addFiles(await API.pickFolderInput()); } catch {} } };
$('clear').onclick = () => { if (!running) { hideDetail(); files = []; batch = null; render(); } };

function dropZone(el, onPaths) {
  let depth = 0;
  el.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; el.classList.add('over'); });
  el.addEventListener('dragover', (e) => e.preventDefault());
  el.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; el.classList.remove('over'); } });
  el.addEventListener('drop', async (e) => {
    e.preventDefault(); depth = 0; el.classList.remove('over');
    const dtFiles = e.dataTransfer && e.dataTransfer.files ? [...e.dataTransfer.files] : [];
    const paths = dtFiles.map((f) => API.pathFor(f)).filter(Boolean);
    if (paths.length) {
      try { await onPaths(paths); } catch {}
    }
  });
}
dropZone($('batchView'), async (paths) => { if (!running) addFiles(await API.expand(paths)); });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

// ---------------- tabs ----------------
let tab = 'batch';
function setTab(nextTab) {
  if (nextTab !== 'batch' && nextTab !== 'single') return;
  tab = nextTab;
  hideDetail();
  $('tabs').querySelectorAll('button').forEach((x) => {
    const on = x.dataset.v === tab;
    x.classList.toggle('on', on);
    x.setAttribute('aria-selected', String(on));
  });
  $('batchView').hidden = tab !== 'batch'; $('batchTools').hidden = tab !== 'batch';
  $('singleView').hidden = tab !== 'single'; $('singleTools').hidden = tab !== 'single';
  if (tab === 'single' && single.res) requestAnimationFrame(sLayout);
}
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  setTab(b.dataset.v);
});
$('tabs').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const btns = [...$('tabs').querySelectorAll('button')];
  const idx = btns.indexOf(document.activeElement);
  if (idx < 0) return;
  e.preventDefault();
  const next = btns[(idx + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length];
  setTab(next.dataset.v);
  next.focus();
});

// ---------------- statistics ----------------
const ENC_COLORS = { Jpegli: '#4f8cff', MozJPEG: '#7cc4ff', WebP: '#3ecf8e', AVIF: '#c77dff', 'JPEG XL': '#ff9f43',
  'JPEG XL lossless': '#ffc58f', 'PNG (oxipng)': '#9fd3a8', 'WebP lossless': '#8de0b8', 'Lossless repack': '#f2cc59', Original: '#5d657a' };
const AT = 'pixelpress.alltime';
function sanitizeAllTime(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const nonNeg = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0; };
  const history = Array.isArray(r.history) ? r.history.filter((b) => b && typeof b === 'object' && !Array.isArray(b)).slice(-200).map((b) => ({
    date: Number.isFinite(Number(b.date)) ? Number(b.date) : Date.now(),
    count: nonNeg(b.count),
    before: nonNeg(b.before),
    after: nonNeg(b.after),
    avgScore: b.avgScore != null && Number.isFinite(Number(b.avgScore)) ? Number(b.avgScore) : null,
    ms: nonNeg(b.ms),
    wins: b.wins && typeof b.wins === 'object' && !Array.isArray(b.wins) ? b.wins : {},
  })) : [];
  return {
    images: nonNeg(r.images),
    before: nonNeg(r.before),
    after: nonNeg(r.after),
    batches: nonNeg(r.batches),
    history,
  };
}
let allTime;
try { allTime = sanitizeAllTime(JSON.parse(localStorage.getItem(AT) || 'null')); } catch { allTime = sanitizeAllTime(null); }
const saveAll = () => { try { localStorage.setItem(AT, JSON.stringify(allTime)); } catch {} };

let batch = null; // { idxs:[], started, ended }
let lastCounted = null;
let lastBatchWhen = null;

function batchStats(idxs) {
  const done = idxs.map((i) => files[i]).filter((f) => f && f.result && f.result.ok);
  const before = done.reduce((a, f) => a + f.size, 0);
  const after = done.reduce((a, f) => a + (Number(f.result.newSize) || 0), 0);
  // measured quality scores only: a lossless result's fixed 100 is not a measurement
  const scores = done.map((f) => { const w = f.result.winner; return w && !f.result.lossless && w.key !== 'lossless' && !/^ll_/.test(w.key || '') && Number.isFinite(w.score) ? w.score : null; }).filter((x) => x != null);
  const pcts = done.filter((f) => f.size > 0 && Number.isFinite(f.result.newSize)).map((f) => 1 - f.result.newSize / f.size);
  const wins = {};
  for (const f of done) { const k = f.result.winner ? f.result.winner.label : 'Original'; wins[k] = (wins[k] || 0) + 1; }
  const errors = idxs.filter((i) => files[i] && files[i].status === 'error').length;
  return { count: done.length, errors, before, after,
    avgScore: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
    best: pcts.length ? Math.max(...pcts) : null, worst: pcts.length ? Math.min(...pcts) : null, wins };
}
const pct = (b, a) => (b ? Math.round((1 - a / b) * 1000) / 10 : 0);
const fmtTime = (ms) => { const s = Math.max(0, Math.round((Number(ms) || 0) / 1000)); return s < 60 ? s + ' s' : `${Math.floor(s / 60)} min ${s % 60} s`; };

function winsHtml(wins) {
  const tot = Object.values(wins).reduce((a, b) => a + (Number(b) || 0), 0);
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
      return `<tr><td>${esc(new Date(b.date).toLocaleString())}</td><td class="r">${b.count}</td><td class="r">${fmtBytes(b.before)}</td><td class="r">${fmtBytes(b.after)}</td><td class="r saved${p < 0 ? ' up' : ''}">${fmtPct(p)}</td><td class="r">${b.avgScore != null && Number.isFinite(b.avgScore) ? b.avgScore.toFixed(1) : '—'}</td><td class="r">${fmtTime(b.ms)}</td><td>${top ? esc(top[0]) : ''}</td></tr>`;
    }).join('')}</table>` : '<div style="padding:12px" class="hint">No batches yet.</div>';
}
$('histBtn').onclick = () => {
  const h = $('history');
  h.hidden = !h.hidden;
  $('histBtn').textContent = h.hidden ? 'Batch history ▾' : 'Batch history ▴';
  $('histBtn').setAttribute('aria-expanded', String(!h.hidden));
  if (!h.hidden) paintHistory();
};
$('resetAll').onclick = () => {
  if (!confirm('Reset all-time statistics and batch history?')) return;
  allTime = sanitizeAllTime(null);
  lastCounted = null;
  saveAll(); paintStats(); paintHistory();
};

function finishBatch(undoable) {
  if (!batch) return;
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
  if (S.outputMode === 'folder' && !outRoot) {
    if (!(await pickOutputFolder())) return;
    $('outFolder').hidden = false;
  }
  hideDetail();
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
  } catch (e) {
    alert('Optimization failed: ' + String((e && e.message) || e));
  } finally {
    running = false; $('cancel').hidden = true; $('cancel').disabled = false;
    pending = [];
    files.forEach((f) => { if (f.status === 'working') { f.status = 'queued'; f.stage = ''; } });
    finishBatch(batchRes && batchRes.undoable);
    render();
    refreshUndo();
  }
};

// ---------------- undo last batch ----------------
async function refreshUndo() {
  let u = null;
  try { u = await API.undoInfo(); } catch { u = null; }
  $('undo').hidden = !u || running;
  if (u) $('undo').title = `Put everything back as it was before the batch of ${new Date(u.when).toLocaleString()} (${u.outputs + u.replaced} files)`;
}
$('undo').onclick = async () => {
  if (running) return;
  let u = null;
  try { u = await API.undoInfo(); } catch { u = null; }
  if (!u) return refreshUndo();
  const what = [u.replaced ? `${u.replaced} original(s) restored from the Recycle Bin, optimized versions removed` : '', u.outputs ? `${u.outputs} output file(s) moved to the Recycle Bin` : ''].filter(Boolean).join('\n');
  if (!confirm(`Undo the batch of ${new Date(u.when).toLocaleString()}?\n\n${what}`)) return;
  $('undo').disabled = true;
  let r;
  try { r = await API.undoLast(); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; } finally { $('undo').disabled = false; }
  if (!r || !r.ok) { alert((r && r.error) || 'Undo failed.'); return refreshUndo(); }
  const failed = Array.isArray(r.failed) ? r.failed : [];
  // rows of that batch that were actually undone can be optimized again; keep failed rows intact
  const isOurBatch = lastBatchWhen == null || Math.abs(u.when - lastBatchWhen) < 10000;
  if (isOurBatch) {
    const failedSet = new Set(failed.map((x) => String((x && x.file) || '').toLowerCase()));
    files.forEach((f) => {
      if (f.status !== 'done') return;
      const pKey = f.path.toLowerCase();
      const dKey = f.result && f.result.dest ? f.result.dest.toLowerCase() : '';
      if (failedSet.has(pKey) || (dKey && failedSet.has(dKey))) return;
      f.status = 'queued'; f.result = null; f.overwritten = false;
    });
    if (!failed.length) batch = null;
  }
  if (!failed.length && u && lastCounted && Math.abs(u.when - lastCounted.when) < 10000) {
    allTime.images = Math.max(0, allTime.images - lastCounted.count);
    allTime.before = Math.max(0, allTime.before - lastCounted.before);
    allTime.after = Math.max(0, allTime.after - lastCounted.after);
    allTime.batches = Math.max(0, allTime.batches - 1);
    if (allTime.history.length && allTime.history[allTime.history.length - 1].date === lastCounted.when) allTime.history.pop();
    lastCounted = null;
    saveAll();
  }
  render(); paintStats(); if (!$('history').hidden) paintHistory();
  alert(`Undo finished.\n${r.restored} original(s) restored, ${r.removed} output file(s) removed.` + (failed.length ? `\n\n${failed.length} could not be undone (their current files were left alone):\n` + failed.slice(0, 8).map((x) => `${baseName(x.file)}: ${x.error}`).join('\n') : ''));
  refreshUndo();
};
refreshUndo();
let pending = [];
API.onProgress((d) => {
  if (!d || typeof d.idx !== 'number') return;
  const i = pending[d.idx]; const f = files[i]; if (!f) return;
  f.status = d.status;
  if (d.status === 'working') { f.stage = d.stage || ''; }
  else if (d.status === 'queued') { f.stage = ''; f.result = null; }
  else { f.stage = ''; f.result = d; }
  renderRow(i);
});
$('cancel').onclick = () => { $('cancel').disabled = true; API.cancel().catch(() => {}); };

// ---------------- compare ----------------
let zoom = false, pos = 50, cmpToken = 0, cmpPrevFocus = null;
function setSplit(stageId, clipId, lineId, nextPos) {
  const p = Math.max(0, Math.min(100, nextPos));
  $(clipId).style.width = p + '%';
  $(lineId).style.left = p + '%';
  $(stageId).setAttribute('aria-valuenow', String(Math.round(p)));
  return p;
}
function clearImg(img) {
  img.onload = null;
  img.onerror = null;
  img.removeAttribute('src');
}
function openCompare(f, trigger) {
  if (!f || !f.result || !f.result.dest) return;
  hideDetail();
  cmpPrevFocus = trigger || document.activeElement;
  const tok = ++cmpToken;
  const base = $('cmpBase'), top = $('cmpTop'), errEl = $('cmpErr'), inner = $('cmpInner');
  clearImg(base); clearImg(top);
  errEl.hidden = true; errEl.textContent = '';
  inner.hidden = false;
  $('cmpTitle').textContent = `${baseName(f.path)} — ${fmtBytes(f.size)} → ${fmtBytes(f.result.newSize)}${f.result.winner ? ` (${f.result.winner.label})` : ''}`;
  let failed = false;
  const onLoad = () => { if (tok !== cmpToken || failed) return; layoutCmp(); };
  const onErr = (which) => () => {
    if (tok !== cmpToken) return;
    failed = true;
    inner.hidden = true;
    errEl.textContent = `Could not load ${which} image preview. The file may have been moved or is not displayable.`;
    errEl.hidden = false;
  };
  base.onload = onLoad;
  top.onload = onLoad;
  base.onerror = onErr('optimized');
  top.onerror = onErr('original');
  base.src = fileUrl(f.result.dest);
  top.src = fileUrl(f.path);
  $('cmp').hidden = false;
  zoom = false;
  $('cmpStage').classList.remove('zoom');
  $('cmpZoom').textContent = '100%';
  $('cmpZoom').setAttribute('aria-pressed', 'false');
  pos = setSplit('cmpStage', 'cmpClip', 'cmpLine', 50);
  layoutCmp();
  $('cmpClose').focus();
}
function closeCompare() {
  if ($('cmp').hidden) return;
  cmpToken++;
  clearImg($('cmpBase'));
  clearImg($('cmpTop'));
  $('cmpErr').hidden = true;
  $('cmpInner').hidden = false;
  $('cmp').hidden = true;
  if (cmpPrevFocus && cmpPrevFocus.isConnected) {
    try { cmpPrevFocus.focus(); } catch {}
  }
  cmpPrevFocus = null;
}
function layoutCmp() {
  const base = $('cmpBase');
  const rc = base.getBoundingClientRect();
  if (rc.width > 0 && rc.height > 0) {
    const top = $('cmpTop');
    top.style.width = rc.width + 'px';
    top.style.height = rc.height + 'px';
  }
  setSplit('cmpStage', 'cmpClip', 'cmpLine', pos);
}
$('cmpStage').addEventListener('mousemove', (e) => {
  const rc = $('cmpInner').getBoundingClientRect(); if (!rc.width) return;
  pos = setSplit('cmpStage', 'cmpClip', 'cmpLine', ((e.clientX - rc.left) / rc.width) * 100);
});
$('cmpStage').addEventListener('keydown', (e) => {
  const step = e.shiftKey ? 1 : 5;
  if (e.key === 'ArrowLeft') { e.preventDefault(); pos = setSplit('cmpStage', 'cmpClip', 'cmpLine', pos - step); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); pos = setSplit('cmpStage', 'cmpClip', 'cmpLine', pos + step); }
  else if (e.key === 'Home') { e.preventDefault(); pos = setSplit('cmpStage', 'cmpClip', 'cmpLine', 0); }
  else if (e.key === 'End') { e.preventDefault(); pos = setSplit('cmpStage', 'cmpClip', 'cmpLine', 100); }
});
$('cmpZoom').onclick = () => {
  zoom = !zoom;
  $('cmpStage').classList.toggle('zoom', zoom);
  $('cmpZoom').textContent = zoom ? 'Fit' : '100%';
  $('cmpZoom').setAttribute('aria-pressed', String(zoom));
  requestAnimationFrame(layoutCmp);
};
$('cmpClose').onclick = closeCompare;
window.addEventListener('resize', () => { if (!$('cmp').hidden) layoutCmp(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const cmpOpen = !$('cmp').hidden;
    const detailOpen = !$('detail').hidden;
    if (cmpOpen || detailOpen) e.preventDefault();
    if (cmpOpen) closeCompare();
    if (detailOpen) hideDetail(!cmpOpen);
    return;
  }
  if (e.key === 'Tab' && !$('cmp').hidden) {
    const focusable = [$('cmpZoom'), $('cmpClose'), $('cmpStage')].filter((el) => el && !el.hidden && !el.disabled);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (e.shiftKey && (document.activeElement === first || !$('cmp').contains(document.activeElement))) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !$('cmp').contains(document.activeElement))) {
      e.preventDefault(); first.focus();
    }
  }
});

// ---------------- single image ----------------
const single = { file: null, id: null, res: null, sel: null, busy: false, saving: false, replaced: false, zoom: false, pos: 50 };
let singleImgToken = 0;

function syncSingleButtons() {
  const locked = running || single.busy || single.saving;
  const hasSel = !!(single.sel && single.res && single.res.ok);
  $('sOpen').disabled = locked;
  $('sRerun').disabled = locked || !single.file;
  $('sSaveAs').disabled = locked || !hasSel;
  $('sSave').disabled = locked || !hasSel || single.replaced;
}
function loadSingleCompare(topSrc, baseSrc, errMsg) {
  const tok = ++singleImgToken;
  const base = $('sBase'), top = $('sTop'), errEl = $('sPreviewErr'), inner = $('sInner');
  clearImg(base); clearImg(top);
  if (!baseSrc && !topSrc) {
    inner.hidden = true;
    errEl.textContent = errMsg || 'Preview unavailable for this image.';
    errEl.hidden = false;
    return;
  }
  const actualBase = baseSrc || topSrc;
  const actualTop = topSrc || actualBase;
  errEl.hidden = true; errEl.textContent = '';
  inner.hidden = false;
  let failed = false;
  const onLoad = () => { if (tok !== singleImgToken || failed) return; sLayout(); };
  const onErr = () => {
    if (tok !== singleImgToken) return;
    failed = true;
    inner.hidden = true;
    errEl.textContent = errMsg || 'Could not load preview for this candidate.';
    errEl.hidden = false;
  };
  base.onload = onLoad;
  top.onload = onLoad;
  base.onerror = onErr;
  top.onerror = onErr;
  top.src = actualTop;
  base.src = actualBase;
}

async function singleLoad(paths) {
  if (running || single.busy) return;
  let list = [];
  try { list = await API.expand(paths); } catch { list = []; }
  if (running || single.busy) return;
  if (!Array.isArray(list) || !list.length) { alert('Drop a JPG, HEIC or PNG image.'); return; }
  single.file = list[0];
  singleAnalyze();
}
dropZone($('singleView'), singleLoad);
$('sOpen').onclick = async () => {
  if (running || single.busy) return;
  let l = [];
  try { l = await API.pickFiles(); } catch { l = []; }
  if (!running && !single.busy && Array.isArray(l) && l.length) { single.file = l[0]; singleAnalyze(); }
};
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
  $('sPreviewErr').hidden = true;
  const started = Date.now();
  let res;
  try {
    res = await API.analyze({ file: single.file, opts: { ...S, formats: { ...S.formats } }, prevId: single.id });
  } catch (e) {
    res = { ok: false, id: single.id, error: String((e && e.message) || e) };
  } finally {
    single.busy = false; $('sBusy').hidden = true;
    $('start').disabled = !files.length || running;
  }
  single.id = res ? res.id : single.id;
  single.res = res || { ok: false, error: 'Analysis failed.' };
  const fallbackOrig = single.res.original ? fileUrl(single.res.original) : (!/\.(hei[cf]|tiff?)$/i.test(single.file.path) ? fileUrl(single.file.path) : '');
  if (!single.res.ok || !single.res.candidates || !single.res.candidates.length) {
    $('sErr').textContent = single.res.error || (single.res.errors || []).join('\n') || 'No result.';
    loadSingleCompare(fallbackOrig, fallbackOrig, 'Preview unavailable.');
    syncSingleButtons();
    return;
  }
  $('sTargetInfo').textContent += ` · ${fmtTime(Date.now() - started)}`;
  $('sErr').textContent = (single.res.errors || []).join('\n');
  singleSelect(single.res.winnerKey || single.res.candidates[0].key);
}
API.onAnalyzeProgress((d) => { if (single.busy && d && d.stage != null) $('sStageTxt').textContent = 'Analyzing… ' + d.stage; });

function singleSelect(key) {
  const res = single.res;
  if (!res || !res.candidates) return;
  const c = res.candidates.find((x) => x.key === key);
  if (!c) return;
  single.sel = key;
  const orig = single.file ? single.file.size : 0;
  const max = Math.max(orig, ...res.candidates.map((x) => Number(x.size) || 0));
  $('sList').innerHTML = res.candidates.map((x) => {
    const p = orig > 0 && Number.isFinite(x.size) ? Math.round((1 - x.size / orig) * 100) : 0;
    const isSel = x.key === key;
    return `<div class="res ${isSel ? 'sel' : ''} ${x.belowTarget ? 'miss' : ''}" data-k="${esc(x.key)}" role="option" tabindex="0" aria-selected="${isSel}">
      <div class="n">${esc(x.label)}${x.key === res.winnerKey ? '<span class="star" title="Automatic pick">★</span>' : ''}</div>
      <div class="sz">${fmtBytes(x.size)}</div>
      <div class="meta">${esc(x.setting)} · score ${fmtScore(x.score) || '—'}${x.belowTarget ? ' · below target' : ''}${x.preview ? '' : ' · no preview'}</div>
      <div class="pct ${p < 0 ? 'up' : ''}">${fmtPct(p)}</div>
      <div class="barw"><div style="width:${max > 0 ? (x.size / max) * 100 : 0}%"></div></div>
    </div>`;
  }).join('');
  $('sRightTag').textContent = `${c.label} ▶`;
  const origSrc = res.original ? fileUrl(res.original) : (single.file && !/\.(hei[cf]|tiff?)$/i.test(single.file.path) ? fileUrl(single.file.path) : '');
  const candSrc = c.preview ? fileUrl(c.preview) : origSrc;
  loadSingleCompare(origSrc, candSrc, c.preview ? 'Could not load preview for this candidate.' : 'Preview unavailable for this format.');
  syncSingleButtons();
}
$('sList').addEventListener('click', (e) => { const r = e.target.closest('.res'); if (r) singleSelect(r.dataset.k); });
$('sList').addEventListener('keydown', (e) => {
  const cur = e.target.closest('.res'); if (!cur) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    singleSelect(cur.dataset.k);
    const nextEl = $('sList').querySelector(`.res[data-k="${CSS.escape(cur.dataset.k)}"]`);
    if (nextEl) nextEl.focus();
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const items = [...$('sList').querySelectorAll('.res')];
    const idx = items.indexOf(cur);
    if (idx < 0) return;
    const target = items[(idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
    if (target) {
      singleSelect(target.dataset.k);
      const nextEl = $('sList').querySelector(`.res[data-k="${CSS.escape(target.dataset.k)}"]`);
      if (nextEl) nextEl.focus();
    }
  }
});

function sLayout() {
  const rc = $('sBase').getBoundingClientRect();
  if (rc.width > 0 && rc.height > 0) {
    $('sTop').style.width = rc.width + 'px';
    $('sTop').style.height = rc.height + 'px';
  }
  setSplit('sStage', 'sClip', 'sLine', single.pos);
}
$('sStage').addEventListener('mousemove', (e) => {
  const rc = $('sInner').getBoundingClientRect(); if (!rc.width) return;
  single.pos = setSplit('sStage', 'sClip', 'sLine', ((e.clientX - rc.left) / rc.width) * 100);
});
$('sStage').addEventListener('keydown', (e) => {
  const step = e.shiftKey ? 1 : 5;
  if (e.key === 'ArrowLeft') { e.preventDefault(); single.pos = setSplit('sStage', 'sClip', 'sLine', single.pos - step); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); single.pos = setSplit('sStage', 'sClip', 'sLine', single.pos + step); }
  else if (e.key === 'Home') { e.preventDefault(); single.pos = setSplit('sStage', 'sClip', 'sLine', 0); }
  else if (e.key === 'End') { e.preventDefault(); single.pos = setSplit('sStage', 'sClip', 'sLine', 100); }
});
$('sZoom').onclick = () => {
  single.zoom = !single.zoom;
  $('sStage').classList.toggle('zoom', single.zoom);
  $('sZoom').textContent = single.zoom ? 'Fit' : '100%';
  $('sZoom').setAttribute('aria-pressed', String(single.zoom));
  requestAnimationFrame(sLayout);
};
window.addEventListener('resize', () => { if (tab === 'single') sLayout(); });

async function singleSave(mode) {
  if (!single.sel || running || single.busy || single.saving) return;
  if (mode === 'auto' && single.replaced) return;
  if (mode === 'auto' && S.outputMode === 'folder' && !outRoot) {
    if (!(await pickOutputFolder())) return;
    $('outFolder').hidden = false;
  }
  if (mode === 'auto' && S.outputMode === 'overwrite' && !confirm('Replace the original? It will be moved to the Recycle Bin.')) return;
  single.saving = true;
  syncSingleButtons();
  let r;
  try {
    r = await API.saveCandidate({ id: single.id, key: single.sel, mode, opts: { ...S, formats: { ...S.formats } }, outRoot });
  } catch (e) {
    r = { ok: false, error: String((e && e.message) || e) };
  } finally {
    single.saving = false;
    syncSingleButtons();
  }
  if (!r || r.cancelled) return;
  if (!r.ok) { alert(r.error || 'Could not save file.'); return; }
  if (mode === 'auto' && S.outputMode === 'overwrite') { single.replaced = true; syncSingleButtons(); }
  const c = single.res && single.res.candidates && single.res.candidates.find((x) => x.key === single.sel);
  if (c && single.file && Number.isFinite(c.size)) {
    allTime.images += 1; allTime.before += single.file.size; allTime.after += c.size; saveAll(); paintStats();
  }
  if (r.dest) API.reveal(r.dest).catch(() => {});
}
$('sSave').onclick = () => singleSave('auto');
$('sSaveAs').onclick = () => singleSave('saveas');

render();


// ---------------- About ----------------
let aboutLoaded = false;
async function openAbout() {
  $('about').hidden = false;
  $('aboutClose').focus();
  if (aboutLoaded) return;
  try {
    const a = await API.aboutInfo();
    $('aboutVersion').textContent = `Version ${a.version}`;
    $('aboutDataPath').textContent = a.dataDir + (a.portable ? '' : '  (not portable: ' + a.portableReason + ')');
    $('aboutRuntime').textContent = `Electron ${a.electron} · Chromium ${a.chrome} · Node ${a.node}`;
    aboutLoaded = true;
  } catch {}
}
function closeAbout() { $('about').hidden = true; $('aboutBtn').focus(); }
$('aboutBtn').addEventListener('click', openAbout);
$('aboutClose').addEventListener('click', closeAbout);
$('about').addEventListener('click', (e) => { if (e.target === $('about')) closeAbout(); });
$('aboutGithub').addEventListener('click', () => API.aboutOpen('github'));
$('aboutLicences').addEventListener('click', () => API.aboutOpen('licences'));
$('aboutData').addEventListener('click', () => API.aboutOpen('data'));
document.addEventListener('keydown', (e) => {
  if (e.key === 'F1') { e.preventDefault(); openAbout(); }
  else if (e.key === 'Escape' && !$('about').hidden) closeAbout();
});
Promise.resolve().then(() => API.aboutInfo()).then((a) => { if (a && a.version) $('aboutVer').textContent = a.version; }).catch(() => {});
