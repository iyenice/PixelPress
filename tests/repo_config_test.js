// Standalone verification of package.json, build scripts, pack.sh sed hooks, CI YAML, and portability.
// Run: node tests/repo_config_test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
}

function walkFiles(dir, filterFn) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p, filterFn));
    else if (!filterFn || filterFn(p)) out.push(p);
  }
  return out;
}

// 1. package.json validity & required fields
{
  let pkg = null, err = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')); } catch (e) { err = e; }
  check('package.json is valid JSON', !err && !!pkg, err ? err.message : '');
  if (pkg) {
    check('package.json has name, version, main=src/main.js', !!pkg.name && !!pkg.version && pkg.main === 'src/main.js');
    const scripts = pkg.scripts || {};
    check('package.json defines start, test, and lint:syntax scripts',
      typeof scripts.start === 'string' && typeof scripts.test === 'string' && typeof scripts['lint:syntax'] === 'string',
      JSON.stringify(Object.keys(scripts)));
    const dev = pkg.devDependencies || {};
    check('package.json pins devDependencies (electron, resedit, @electron/asar)',
      typeof dev.electron === 'string' && typeof dev.resedit === 'string' && typeof dev['@electron/asar'] === 'string',
      JSON.stringify(dev));
    check('package.json pins Electron 45',
      typeof dev.electron === 'string' && /^[\^~]?45\./.test(dev.electron),
      String(dev.electron));
  }
}

// 2. Zero hardcoded developer home paths across source, build, native, and test scripts
{
  const FORBIDDEN_PREFIX = '/' + 'home/' + 'claude';
  const dirs = ['src', 'build', 'native', 'tests'];
  const hits = [];
  for (const d of dirs) {
    for (const f of walkFiles(path.join(ROOT, d), (p) => /\.(js|mjs|cjs|py|sh|cmake|cmd|c|cc|h|html|css|yml|yaml|json)$/i.test(p))) {
      const txt = fs.readFileSync(f, 'utf8');
      if (txt.includes(FORBIDDEN_PREFIX)) hits.push(path.relative(ROOT, f));
    }
  }
  check('No hardcoded developer home paths in src/, build/, native/, or test scripts', hits.length === 0, hits.join(', '));
}

// 3. build/pack.sh sed hooks actually match src/main.js and produce syntax-valid JS
{
  const packSh = fs.readFileSync(path.join(ROOT, 'build', 'pack.sh'), 'utf8');
  const mainJs = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');

  check('build/pack.sh copies src/ recursively (for src/engine/ submodules)', /cp\s+-[a-zA-Z]*[rRa][a-zA-Z]*\s+[^\n]*src/.test(packSh));
  check('build/pack.sh auto-detects python3/python for cross-platform zip handling', /for py in .*python3 python/.test(packSh));

  // Verify the 3 sed operations match and transform main.js cleanly
  const hasExportLine = /PIXELPRESS_TEST\) module\.exports/.test(mainJs);
  const hasWhenReadyLine = /^else if \(!process\.env\.PIXELPRESS_TEST\) app\.whenReady/m.test(mainJs);
  const hasBinmapLine = /^const BINMAP = /m.test(mainJs);
  check('pack.sh sed targets all exist in src/main.js', hasExportLine && hasWhenReadyLine && hasBinmapLine,
    `exports=${hasExportLine} whenReady=${hasWhenReadyLine} binmap=${hasBinmapLine}`);

  const transformed = mainJs
    .split(/\r?\n/)
    .filter((l) => !/PIXELPRESS_TEST\) module\.exports/.test(l))
    .map((l) => l
      .replace(/^else if \(!process\.env\.PIXELPRESS_TEST\) app\.whenReady/, 'else app.whenReady')
      .replace(/^const BINMAP = .*$/, 'const BINMAP = null;')
    )
    .join('\n');

  const tmpFile = path.join(os.tmpdir(), `pp-pack-check-${process.pid}.js`);
  try {
    fs.writeFileSync(tmpFile, transformed);
    const syn = spawnSync(process.execPath, ['--check', tmpFile], { encoding: 'utf8' });
    check('src/main.js remains syntax-valid after pack.sh sed transforms', syn.status === 0, (syn.stderr || '').trim());
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

// 4. .github/workflows/ci.yml validity & coverage
{
  const ciPath = path.join(ROOT, '.github', 'workflows', 'ci.yml');
  const exists = fs.existsSync(ciPath);
  check('.github/workflows/ci.yml exists', exists);
  if (exists) {
    const yml = fs.readFileSync(ciPath, 'utf8');
    const hasTabs = /^\t/m.test(yml);
    check('ci.yml uses spaces (no leading tabs)', !hasTabs);
    check('ci.yml defines push/pull_request triggers and jobs', /\bon:/m.test(yml) && /\bjobs:/m.test(yml) && /push/.test(yml) && /pull_request/.test(yml));
    check('ci.yml tests both ubuntu-latest and windows-latest', /ubuntu-latest/.test(yml) && /windows-latest/.test(yml));
    check('ci.yml runs audit_fixes_test.js or npm test', /audit_fixes_test\.js|npm test/.test(yml));
  }
}

// 5. build/build.sh mentions cjpegli and MozJPEG (cjpeg/djpeg/jpegtran)
{
  const buildSh = fs.readFileSync(path.join(ROOT, 'build', 'build.sh'), 'utf8');
  check('build/build.sh includes cjpegli and mozjpeg build steps',
    /cjpegli/i.test(buildSh) && /mozjpeg/i.test(buildSh));
}

// 6. Syntax check every .js and .mjs file under src/, build/, and tests/
{
  const jsFiles = [
    ...walkFiles(path.join(ROOT, 'src'), (p) => /\.(js|mjs|cjs)$/i.test(p)),
    ...walkFiles(path.join(ROOT, 'build'), (p) => /\.(js|mjs|cjs)$/i.test(p)),
    ...walkFiles(path.join(ROOT, 'tests'), (p) => /\.(js|mjs|cjs)$/i.test(p)),
  ];
  const bad = [];
  for (const f of jsFiles) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) bad.push(`${path.relative(ROOT, f)}: ${(r.stderr || '').trim()}`);
  }
  check(`node --check passes on all ${jsFiles.length} JS/MJS files in src/, build/, tests/`, bad.length === 0, bad.join(' | '));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
