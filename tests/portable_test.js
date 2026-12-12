// Portable mode: everything PixelPress writes for itself must go into "data" next to the exe.
// Run: node tests/portable_test.js   (no binaries needed)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setupPortable } = require('../src/engine/portable');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`); };

function fakeApp({ packaged = true, appData }) {
  const paths = { appData, userData: path.join(appData, 'PixelPress') };
  return { isPackaged: packaged, paths, getPath: (k) => paths[k], setPath: (k, v) => { paths[k] = v; } };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-portable-'));
try {
  const appData = path.join(root, 'AppData', 'Roaming');
  const old = path.join(appData, 'PixelPress');
  fs.mkdirSync(path.join(old, 'Local Storage', 'leveldb'), { recursive: true });
  fs.writeFileSync(path.join(old, 'Local Storage', 'leveldb', '000003.log'), 'settings and presets');
  fs.writeFileSync(path.join(old, 'last-batch.json'), '{"entries":[]}');
  fs.writeFileSync(path.join(old, 'unrelated.bin'), 'x');
  const exeDir = path.join(root, 'PixelPress');
  fs.mkdirSync(exeDir);

  // 1. packaged app, writable folder
  let app = fakeApp({ appData }), env = {};
  let st = setupPortable(app, { baseDir: exeDir, env });
  const data = path.join(exeDir, 'data');
  check('portable mode is on', st.portable === true && st.dataDir === data, JSON.stringify(st));
  check('settings, session, crash dumps, logs and temp all point into data', ['userData', 'sessionData', 'crashDumps', 'logs', 'temp'].every((k) => String(app.paths[k]).startsWith(data)),
    JSON.stringify(app.paths));
  check('work files (TEMP/TMP) go to data\\temp', env.TEMP === path.join(data, 'temp') && env.TMP === env.TEMP && fs.existsSync(env.TEMP));
  check('old settings, presets and undo record copied on first run', fs.readFileSync(path.join(data, 'Local Storage', 'leveldb', '000003.log'), 'utf8') === 'settings and presets'
    && fs.existsSync(path.join(data, 'last-batch.json')) && !fs.existsSync(path.join(data, 'unrelated.bin')), (st.copied || []).join(', '));
  check('the old AppData profile is left as it was (copied, not moved)', fs.existsSync(path.join(old, 'last-batch.json')) && fs.existsSync(path.join(old, 'Local Storage')));

  // 2. second start: no second copy over newer data
  fs.writeFileSync(path.join(data, 'last-batch.json'), '{"entries":[1]}');
  app = fakeApp({ appData }); env = {};
  st = setupPortable(app, { baseDir: exeDir, env });
  check('later starts never copy over the portable data again', fs.readFileSync(path.join(data, 'last-batch.json'), 'utf8') === '{"entries":[1]}' && (st.copied || []).length === 0);

  // 3. read-only location: fall back, change nothing
  const ro = path.join(root, 'ReadOnly');
  fs.mkdirSync(ro); fs.chmodSync(ro, 0o555);
  const canWrite = (() => { try { fs.writeFileSync(path.join(ro, 'x'), ''); fs.rmSync(path.join(ro, 'x')); return true; } catch { return false; } })();
  if (canWrite) console.log('SKIP read-only fallback (running as a user that can write anywhere)');
  else {
    app = fakeApp({ appData }); env = {};
    st = setupPortable(app, { baseDir: ro, env });
    check('read-only folder: falls back to the normal locations and says why', st.portable === false && /cannot write/.test(st.reason) && app.paths.userData === path.join(appData, 'PixelPress') && !env.TEMP, st.reason);
  }
  fs.chmodSync(ro, 0o755);

  // 4. running from source: off unless asked for
  app = fakeApp({ packaged: false, appData }); env = {};
  st = setupPortable(app, { env });
  check('running from source does not write a data folder into the repo', st.portable === false && app.paths.userData === path.join(appData, 'PixelPress'));
  app = fakeApp({ packaged: true, appData }); env = { PIXELPRESS_PORTABLE: '0' };
  st = setupPortable(app, { baseDir: exeDir, env });
  check('PIXELPRESS_PORTABLE=0 turns it off', st.portable === false);

  // 5. the code never writes its own files anywhere but through getPath / os.tmpdir
  const src = path.join(__dirname, '..', 'src');
  const offenders = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.js$/.test(e.name)) {
    const t = fs.readFileSync(p, 'utf8');
    if (/process\.env\.(APPDATA|LOCALAPPDATA|USERPROFILE)|os\.homedir\(\)|getPath\(['"](appData|home|documents|desktop|downloads)['"]\)/.test(t) && !/portable\.js$/.test(p)) offenders.push(path.relative(src, p));
  } } };
  walk(src);
  check('no other code writes to AppData, the home folder or Documents', offenders.length === 0, offenders.join(', '));
} finally {
  try { fs.chmodSync(path.join(root, 'ReadOnly'), 0o755); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
