import asyncio, json, os, shutil, subprocess, sys, tempfile, time
from playwright.async_api import async_playwright

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
E2E_DIR = os.path.abspath(os.environ.get('PIXELPRESS_E2E_DIR', os.path.join(tempfile.gettempdir(), 'pixelpress-e2e')))
IN_DIR = os.path.join(E2E_DIR, 'in')
BATCH2_DIR = os.path.join(E2E_DIR, 'batch2')
OUT_DIR = os.path.join(E2E_DIR, 'out')
CDP_PORT = int(os.environ.get('PIXELPRESS_CDP_PORT', '9334'))
EXIFTOOL = os.environ.get('PIXELPRESS_EXIFTOOL', 'exiftool')


def resolve_electron():
    if os.environ.get('PIXELPRESS_ELECTRON'):
        return os.environ['PIXELPRESS_ELECTRON']
    ext = '.exe' if os.name == 'nt' else ''
    candidates = [
        os.path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron' + ext),
        os.path.join(REPO_ROOT, 'node_modules', '.bin', 'electron' + ('.cmd' if os.name == 'nt' else '')),
    ]
    for c in candidates:
        if os.path.isfile(c):
            return c
    return shutil.which('electron') or 'electron'


def resolve_binmap():
    if os.environ.get('PIXELPRESS_BINMAP'):
        return json.loads(os.environ['PIXELPRESS_BINMAP'])
    bin_dir = os.environ.get('PIXELPRESS_BIN_DIR')
    if not bin_dir:
        repo_bin = os.path.join(REPO_ROOT, 'bin')
        if os.path.isdir(repo_bin):
            bin_dir = repo_bin
    if not bin_dir:
        return None
    ext = '.exe' if os.name == 'nt' else ''
    names = [
        'ppscore', 'cjpegli', 'ssimulacra2', 'cjxl', 'djxl', 'mozcjpeg',
        'cwebp', 'dwebp', 'avifenc', 'avifdec', 'oxipng', 'djpeg', 'jpegtran',
    ]
    out = {}
    for name in names:
        p = os.path.join(bin_dir, name + ext)
        if os.path.isfile(p):
            out[name] = p
        else:
            found = shutil.which(name)
            if found:
                out[name] = found
    return out or None


results = []


def check(name, ok, detail=''):
    results.append((name, bool(ok), detail))
    print(('PASS' if ok else 'FAIL'), name, detail, flush=True)


async def main():
    os.makedirs(E2E_DIR, exist_ok=True)
    os.makedirs(OUT_DIR, exist_ok=True)
    env = dict(
        os.environ,
        ELECTRON_ENABLE_LOGGING='1',
        PIXELPRESS_E2E=json.dumps({
            'files': [
                os.path.join(IN_DIR, 'iPhone6.jpg'),
                os.path.join(IN_DIR, 'rotated.jpg'),
                os.path.join(IN_DIR, 'small.heic'),
            ],
            'folders': [IN_DIR],
            'output': OUT_DIR,
        }),
    )
    binmap = resolve_binmap()
    if binmap:
        env['PIXELPRESS_BINMAP'] = json.dumps(binmap)
    env.pop('NODE_OPTIONS', None)

    cmd = [resolve_electron(), REPO_ROOT, '--no-sandbox', f'--remote-debugging-port={CDP_PORT}']
    use_xvfb = os.environ.get('PIXELPRESS_USE_XVFB')
    if sys.platform.startswith('linux') and (use_xvfb == '1' or (use_xvfb != '0' and not env.get('DISPLAY') and shutil.which('xvfb-run'))):
        cmd = ['xvfb-run', '-a'] + cmd

    log_path = os.path.join(E2E_DIR, 'electron.log')
    log = open(log_path, 'w', encoding='utf-8')
    proc = subprocess.Popen(cmd, env=env, stdout=log, stderr=subprocess.STDOUT)
    try:
        for _ in range(40):
            time.sleep(0.5)
            try:
                import urllib.request
                urllib.request.urlopen(f'http://127.0.0.1:{CDP_PORT}/json/version')
                break
            except Exception:
                pass
        async with async_playwright() as p:
            b = await p.chromium.connect_over_cdp(f'http://127.0.0.1:{CDP_PORT}')
            pg = b.contexts[0].pages[0]
            errs = []
            pg.on('pageerror', lambda e: errs.append(str(e)))
            pg.on('console', lambda m: m.type == 'error' and errs.append(m.text))
            pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
            await pg.wait_for_timeout(1500)
            await pg.reload()
            await pg.wait_for_timeout(1500)
            check('UI script loads without errors', not errs, errs)

            # Add images
            await pg.click('#addFiles')
            await pg.wait_for_timeout(800)
            n = await pg.evaluate("document.querySelectorAll('#rows tr').length")
            check('Add images adds files', n == 3, n)

            # Add folder (recursive, unicode, corrupt, dedupe)
            await pg.click('#addFolder')
            await pg.wait_for_timeout(1000)
            names = await pg.evaluate("[...document.querySelectorAll('#rows .fname')].map(e=>e.textContent)")
            check('Add folder adds recursively, deduplicated', len(names) == 10, f'{len(names)} rows')
            check('Unicode path listed', 'çiçek ü.jpg' in names)

            # Drop path (same code path as drag-drop: expand + addFiles)
            await pg.evaluate(f"API.expand([{json.dumps(BATCH2_DIR)}]).then(addFiles)")
            await pg.wait_for_timeout(800)
            n = await pg.evaluate("document.querySelectorAll('#rows tr').length")
            check('Drop-path (expand+addFiles) adds folder', n == 17, n)

            # Run optimize on all
            t = time.time()
            await pg.click('#start')
            for _ in range(900):
                await pg.wait_for_timeout(1000)
                st = await pg.evaluate("files.map(f=>f.status)")
                if not await pg.evaluate("running"):
                    break
            dt = time.time() - t
            st = await pg.evaluate(
                "files.map(f=>({n:f.path.split(/[\\\\/]/).pop(),s:f.status,e:f.result&&f.result.error,w:f.result&&f.result.winner&&f.result.winner.label,k:f.result&&f.result.keptOriginal}))"
            )
            print(json.dumps(st, ensure_ascii=False))
            bad = {'garbage.jpg', 'zero.jpg', 'fake.heic', 'truncated.jpg'}
            check('Corrupt files fail gracefully', all(x['s'] == 'error' for x in st if x['n'] in bad), [x for x in st if x['n'] in bad])
            check('All valid files processed', all(x['s'] == 'done' for x in st if x['n'] not in bad | {'truncated.jpg'}), dt)
            trunc = [x for x in st if x['n'] == 'truncated.jpg'][0]
            check('Truncated JPEG refused with clear message', trunc['s'] == 'error' and 'truncated' in (trunc['e'] or ''), trunc)

            in_comp = os.path.join(IN_DIR, 'compressed')
            outs = sorted(os.listdir(in_comp)) if os.path.exists(in_comp) else []
            check('Outputs written next to originals (valid files only)', set(outs) == {'coffee.png', 'iPhone6.jpg', 'nikon.jpg', 'rotated.jpg', 'small.heic'}, outs)
            unicode_dir = os.path.join(IN_DIR, 'Fotoğraflar şğüİ')
            check('Unicode output written', os.path.exists(os.path.join(unicode_dir, 'compressed')), os.listdir(unicode_dir) if os.path.isdir(unicode_dir) else [])
            stats = await pg.evaluate("[document.getElementById('bSaved').textContent, document.getElementById('bState').textContent, document.getElementById('aImages').textContent]")
            check('Batch + all-time stats populated', stats[1] == 'finished' and stats[0] != '—', stats)

            # Metadata
            m = subprocess.run(
                [EXIFTOOL, '-s', '-s', '-s', '-Model', '-GPSLatitude', '-Orientation', os.path.join(in_comp, 'iPhone6.jpg'), os.path.join(in_comp, 'rotated.jpg')],
                capture_output=True, text=True,
            ).stdout
            check('Metadata preserved, rotated photo upright', 'iPhone 6' in m and 'Rotate 90 CW' not in m and m.count('Horizontal (normal)') == 2, m.replace('\n', ' | '))

            # 1.4: settings sliders, undo button, undo removes the outputs
            await pg.wait_for_timeout(600)
            ui = await pg.evaluate("({s:!!document.getElementById('minSavings')&&!!document.getElementById('skipBelowQuality'),u:!document.getElementById('undo').hidden,ms:S.minSavings,sq:S.skipBelowQuality,th:S.threads,auto:S.threadsAuto})")
            check('Min-saving and quality sliders present with defaults', ui['s'] and ui['ms'] == 5 and ui['sq'] == 75, ui)
            check('Parallel jobs set from CPU cores once', ui['auto'] is True and ui['th'] >= 1, ui)
            check('Undo button shown after a batch', ui['u'], ui)
            before = sorted(os.listdir(in_comp))
            await pg.evaluate("window.confirm=()=>true; window.alert=(m)=>{window.__alert=m}")
            await pg.click('#undo')
            await pg.wait_for_timeout(2500)
            after = sorted(os.listdir(in_comp)) if os.path.isdir(in_comp) else []
            msg = await pg.evaluate("window.__alert||''")
            check('Undo removes the batch outputs, originals stay', len(before) >= 5 and len(after) == 0 and os.path.exists(os.path.join(IN_DIR, 'iPhone6.jpg')), [before, after, msg])
            check('Undo button hidden when nothing is left', await pg.evaluate("document.getElementById('undo').hidden"))

            # Cancellation: clear, add batch2, start, stop
            await pg.click('#clear')
            await pg.evaluate(f"API.expand([{json.dumps(BATCH2_DIR)}]).then(addFiles)")
            await pg.wait_for_timeout(500)
            await pg.evaluate("S.threads=1")
            await pg.click('#start')
            await pg.wait_for_timeout(700)
            await pg.click('#cancel', timeout=5000)
            t = time.time()
            while await pg.evaluate("running") and time.time() - t < 300:
                await pg.wait_for_timeout(500)
            st = await pg.evaluate("files.map(f=>f.status)")
            check('Stop halts the batch', st.count('queued') >= 1, st)
            resp = await pg.evaluate("document.getElementById('start').disabled===false")
            check('App responsive after stop', resp)

            # Single image tab
            await pg.click('#tabs button[data-v=single]')
            await pg.click('#sOpen')
            t = time.time()
            while time.time() - t < 120:
                await pg.wait_for_timeout(1000)
                if await pg.evaluate("!single.busy && !!single.res"):
                    break
            c = await pg.evaluate("single.res && single.res.candidates.map(c=>c.label)")
            check('Single image analyze returns candidates', bool(c), c)
            await pg.click('#sSaveAs')
            await pg.wait_for_timeout(1500)
            check('Single image Save as writes file', any('optimized' in f for f in os.listdir(OUT_DIR)), os.listdir(OUT_DIR))
            await pg.screenshot(path=os.path.join(E2E_DIR, 'single.png'))
            await pg.click('#tabs button[data-v=batch]')
            await pg.screenshot(path=os.path.join(E2E_DIR, 'batch.png'))
            check('No renderer errors during run', not errs, errs[:3])
            await b.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except Exception:
            proc.kill()
        log.close()
    print('\nSUMMARY', sum(r[1] for r in results), '/', len(results))


if __name__ == '__main__':
    asyncio.run(main())
