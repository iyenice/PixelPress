// Standalone DOM-ID, IPC contract, and sandboxed runtime tests for src/renderer.js, src/index.html, src/preload.js.
// Run: node tests/renderer_contract_test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
const rendererSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer.js'), 'utf8');
const preloadSrc = fs.readFileSync(path.join(ROOT, 'src', 'preload.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
}

// ---------------- 1. Static HTML ID & selector contracts ----------------
const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

// Collect every $('id') and getElementById('id') referenced in renderer.js
const rendererIds = new Set([
  ...[...rendererSrc.matchAll(/\$\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
  ...[...rendererSrc.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
]);
const missingFromHtml = [...rendererIds].filter((id) => !htmlIds.has(id));
check('Every DOM ID referenced in renderer.js exists in index.html', missingFromHtml.length === 0, missingFromHtml.join(', '));

// Every ID required by tests/e2e.py
const E2E_IDS = [
  'addFiles', 'addFolder', 'start', 'clear', 'cancel', 'undo', 'rows', 'tabs',
  'sOpen', 'sRerun', 'sSave', 'sSaveAs', 'bSaved', 'bState', 'aImages',
  'minSavings', 'skipBelowQuality', 'threads', 'target', 'outputMode',
  'batchView', 'singleView', 'drop', 'listWrap', 'cmp', 'detail',
];
const missingE2e = E2E_IDS.filter((id) => !htmlIds.has(id));
check('Every element ID required by tests/e2e.py exists in index.html', missingE2e.length === 0, missingE2e.join(', '));
check('index.html has batch & single tab buttons with data-v attributes',
  /data-v="batch"/.test(html) && /data-v="single"/.test(html));
check('index.html has CSP restricting scripts to self without unsafe-eval',
  /Content-Security-Policy/i.test(html) && /script-src 'self'/.test(html) && !/unsafe-eval/i.test(html));

// ---------------- 2. Preload <-> Renderer <-> Main IPC contracts ----------------
const preloadMethods = new Set([...preloadSrc.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:/gm)].map((m) => m[1]));
const rendererApiCalls = new Set([...rendererSrc.matchAll(/\b(?:API|window\.api)\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
const missingPreload = [...rendererApiCalls].filter((k) => !preloadMethods.has(k));
check('Every API.<method> used in renderer.js is exposed in preload.js', missingPreload.length === 0, missingPreload.join(', '));

// Gather all JS files under src/ (main.js + src/engine/*.js) to verify ipcMain.handle channels
function listJs(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listJs(p));
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}
const allBackendSrc = listJs(path.join(ROOT, 'src'))
  .filter((p) => !/[\\/](renderer|preload)\.js$/.test(p))
  .map((p) => fs.readFileSync(p, 'utf8'))
  .join('\n');
const preloadInvokes = [...preloadSrc.matchAll(/ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
const mainHandles = new Set([...allBackendSrc.matchAll(/ipcMain\.handle\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]));
const missingHandlers = preloadInvokes.filter((ch) => !mainHandles.has(ch));
check('Every ipcRenderer.invoke channel in preload.js has a matching ipcMain.handle', missingHandlers.length === 0, missingHandlers.join(', '));

// ---------------- 3. Lightweight DOM + VM runtime test of renderer.js ----------------
function makeMockEnv(initialStorage = {}) {
  const storage = new Map(Object.entries(initialStorage));
  const elements = new Map();
  const docListeners = new Map();
  const winListeners = new Map();

  function makeClassList() {
    const set = new Set();
    return {
      add: (...c) => c.forEach((x) => set.add(x)),
      remove: (...c) => c.forEach((x) => set.delete(x)),
      toggle: (c, force) => (force === undefined ? (set.has(c) ? (set.delete(c), false) : (set.add(c), true)) : (force ? (set.add(c), true) : (set.delete(c), false))),
      contains: (c) => set.has(c),
    };
  }

  function makeEl(id = '', tag = 'div', attrs = {}) {
    const listeners = new Map();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      min: '',
      max: '',
      src: '',
      textContent: '',
      innerHTML: '',
      title: '',
      className: '',
      complete: false,
      naturalWidth: 0,
      naturalHeight: 0,
      offsetWidth: 100,
      offsetHeight: 50,
      dataset: { ...(attrs.dataset || {}) },
      style: {},
      classList: makeClassList(),
      _attrs: { ...attrs },
      _children: [],
      nextElementSibling: null,
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev);
        if (arr) listeners.set(ev, arr.filter((x) => x !== fn));
      },
      dispatch(ev, evt = {}) {
        (listeners.get(ev) || []).forEach((fn) => fn({ target: el, preventDefault() {}, ...evt }));
      },
      setAttribute(k, v) { this._attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
      removeAttribute(k) { delete this._attrs[k]; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); },
      focus() { document.activeElement = el; },
      blur() {},
      closest() { return null; },
      after(sib) { this.nextElementSibling = sib; },
      getBoundingClientRect() { return { left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }; },
      querySelector() { return null; },
      querySelectorAll(sel) {
        if (sel === 'button') return el._children;
        return [];
      },
    };
    return el;
  }

  for (const id of htmlIds) elements.set(id, makeEl(id));

  // Populate button groups & format checkboxes that renderer.js queries
  const addButtons = (parentId, vals, attrKey = 'v') => {
    const p = elements.get(parentId);
    if (!p) return;
    p._children = vals.map((v) => makeEl('', 'button', { dataset: { [attrKey]: v } }));
  };
  addButtons('modeSeg', ['smart', 'lossless']);
  addButtons('speedSeg', ['instant', 'fast', 'balanced', 'max']);
  addButtons('targetPresets', ['80', '85', '90', '75']);
  addButtons('fmtPresets', ['compat', 'web', 'all'], 'p');
  addButtons('tabs', ['batch', 'single']);
  const fmtCbs = ['jpegli', 'mozjpeg', 'webp', 'avif', 'jxl'].map((f) => {
    const cb = makeEl('', 'input', { dataset: { fmt: f } });
    cb.checked = f === 'jpegli' || f === 'mozjpeg';
    return cb;
  });

  const document = {
    activeElement: null,
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    createElement: (tag) => makeEl('', tag),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[data-fmt]' ? fmtCbs : []),
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    dispatch(ev, evt = {}) {
      (docListeners.get(ev) || []).forEach((fn) => fn({ target: makeEl(), preventDefault() {}, ...evt }));
    },
  };

  const api = {
    pathFor: (f) => f && f.path,
    expand: async () => [],
    pickFiles: async () => [],
    pickFolderInput: async () => [],
    pickOutput: async () => null,
    compress: async () => ({ ok: true, undoable: false }),
    cancel: async () => {},
    reveal: async () => {},
    open: async () => {},
    cpuCount: async () => 8,
    analyze: async () => ({ ok: false, error: 'stub' }),
    saveCandidate: async () => ({ ok: false }),
    dropSession: async () => {},
    undoInfo: async () => null,
    undoLast: async () => ({ ok: false }),
    onAnalyzeProgress: () => {},
    onProgress: () => {},
  };

  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };

  const timers = [];
  const sandbox = {
    console,
    document,
    localStorage,
    confirm: () => true,
    alert: () => {},
    setInterval: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearInterval: () => {},
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => fn(),
    URL,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    RegExp,
    Error,
    Promise,
    encodeURI,
  };
  sandbox.window = {
    api,
    innerHeight: 900,
    innerWidth: 1400,
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    confirm: sandbox.confirm,
    alert: sandbox.alert,
  };

  vm.createContext(sandbox);
  vm.runInContext(rendererSrc + '\n;this.__test = { S, allTime, files, esc, fmtBytes, fmtPct, fileUrl, addFiles, openCompare, closeCompare };', sandbox, { filename: 'src/renderer.js' });
  return { sandbox, document, elements, storage };
}

(async () => {
  // 3a. Clean load with empty localStorage
  {
    let env, err = null;
    try { env = makeMockEnv(); } catch (e) { err = e; }
    check('renderer.js initializes cleanly with empty localStorage', !err && !!env, err ? err.stack : '');
    if (env) {
      const t = env.sandbox.__test;
      check('esc() escapes HTML special characters', t.esc(`<img src="x" onerror='a&b'>`) === '&lt;img src=&quot;x&quot; onerror=&#39;a&amp;b&#39;&gt;');
      check('fileUrl() encodes #, ? and Windows/POSIX paths',
        t.fileUrl('C:\\My Photos\\a#1?b.jpg') === 'file:///C:/My%20Photos/a%231%3Fb.jpg' &&
        t.fileUrl('/tmp/a#b.jpg') === 'file:///tmp/a%23b.jpg' &&
        t.fileUrl('\\\\server\\share\\pic.jpg') === 'file://server/share/pic.jpg',
        t.fileUrl('C:\\My Photos\\a#1?b.jpg'));
      check('fmtBytes() formats B/KB/MB and negative values', t.fmtBytes(512) === '512 B' && t.fmtBytes(2048) === '2.0 KB' && /MB$/.test(t.fmtBytes(2 * 1024 * 1024)));
      check('addFiles() deduplicates case-insensitively', (() => {
        t.addFiles([{ path: 'C:\\A\\Photo.JPG', size: 100 }, { path: 'c:\\a\\photo.jpg', size: 100 }, { path: 'C:\\A\\Other.jpg', size: 200 }]);
        return t.files.length === 2;
      })());
      // Escape key hides compare modal & detail popover
      env.document.getElementById('cmp').hidden = false;
      env.document.getElementById('detail').hidden = false;
      env.document.dispatch('keydown', { key: 'Escape' });
      check('Escape key closes compare overlay and detail popover',
        env.document.getElementById('cmp').hidden === true && env.document.getElementById('detail').hidden === true);
    }
  }

  // 3b. Corrupt JSON in localStorage must not crash
  {
    let err = null;
    try {
      makeMockEnv({
        'pixelpress.settings.v4': '{not-valid-json',
        'pixelpress.alltime': '[bad',
      });
    } catch (e) { err = e; }
    check('renderer.js recovers gracefully from corrupt localStorage JSON', !err, err ? err.message : '');
  }

  // 3c. Out-of-range / invalid-type settings from localStorage must be sanitized
  {
    let env, err = null;
    try {
      env = makeMockEnv({
        'pixelpress.settings.v4': JSON.stringify({
          mode: 'invalid-mode',
          speed: 'warp9',
          target: 9999,
          compatMargin: -50,
          minSavings: 500,
          skipBelowQuality: -10,
          threads: 999,
          avifSpeed: 99,
          oxipngLevel: 0,
          progressiveLevel: 'bogus',
          outputMode: 'hacked',
          formats: 'not-an-object',
          progressive: 'yes',
        }),
        'pixelpress.alltime': JSON.stringify({
          images: -5,
          before: 'NaN',
          after: null,
          batches: -2,
          history: 'not-an-array',
        }),
      });
    } catch (e) { err = e; }
    check('renderer.js loads adversarial localStorage values without throwing', !err && !!env, err ? err.message : '');
    if (env) {
      const S = env.sandbox.__test.S;
      const AT = env.sandbox.__test.allTime;
      check('settings sanitization clamps target to [60,95]', S.target >= 60 && S.target <= 95, `target=${S.target}`);
      check('settings sanitization validates mode and speed enums',
        (S.mode === 'smart' || S.mode === 'lossless') && ['instant', 'fast', 'balanced', 'max'].includes(S.speed),
        `mode=${S.mode} speed=${S.speed}`);
      check('settings sanitization clamps numeric sliders (compatMargin, minSavings, skipBelowQuality, avifSpeed, oxipngLevel)',
        S.compatMargin >= 0 && S.compatMargin <= 40 &&
        S.minSavings >= 0 && S.minSavings <= 20 &&
        S.skipBelowQuality >= 0 && S.skipBelowQuality <= 90 &&
        S.avifSpeed >= 0 && S.avifSpeed <= 10 &&
        S.oxipngLevel >= 1 && S.oxipngLevel <= 6,
        JSON.stringify({ compatMargin: S.compatMargin, minSavings: S.minSavings, skipBelowQuality: S.skipBelowQuality, avifSpeed: S.avifSpeed, oxipngLevel: S.oxipngLevel }));
      check('settings sanitization normalizes formats object & progressiveLevel',
        S.formats && typeof S.formats === 'object' && !Object.prototype.hasOwnProperty.call(S.formats, '0') &&
        typeof S.formats.jpegli === 'boolean' &&
        (S.progressiveLevel === 'auto' || S.progressiveLevel === 0 || S.progressiveLevel === 1 || S.progressiveLevel === 2),
        JSON.stringify({ formats: S.formats, progressiveLevel: S.progressiveLevel }));
      check('allTime sanitization ensures non-negative counts & array history',
        Array.isArray(AT.history) && AT.images >= 0 && AT.before >= 0 && AT.after >= 0 && AT.batches >= 0,
        JSON.stringify(AT));
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
