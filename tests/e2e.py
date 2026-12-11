import asyncio, json, os, subprocess, time, sys
from playwright.async_api import async_playwright
B='/home/claude/src/libjxl/b/tools/'
BINMAP={'ppscore':B+'ppscore','cjpegli':B+'cjpegli','ssimulacra2':B+'ssimulacra2','cjxl':'/usr/bin/cjxl','djxl':'/usr/bin/djxl','mozcjpeg':'/home/claude/src/mozjpeg/b/cjpeg-static',
 'cwebp':'/usr/bin/cwebp','dwebp':'/usr/bin/dwebp','avifenc':'/usr/bin/avifenc','avifdec':'/usr/bin/avifdec','oxipng':'/home/claude/test/linbin/oxipng','djpeg':'/usr/bin/djpeg','jpegtran':'/usr/bin/jpegtran'}
results=[]
def check(name, ok, detail=''):
    results.append((name, bool(ok), detail)); print(('PASS' if ok else 'FAIL'), name, detail, flush=True)
async def main():
    env=dict(os.environ, PIXELPRESS_BINMAP=json.dumps(BINMAP), ELECTRON_ENABLE_LOGGING='1',
             PIXELPRESS_E2E=json.dumps({'files':['/tmp/e2e/in/iPhone6.jpg','/tmp/e2e/in/rotated.jpg','/tmp/e2e/in/small.heic'],'folders':['/tmp/e2e/in'],'output':'/tmp/e2e/out'}))
    env.pop('NODE_OPTIONS',None)
    log=open('/tmp/e2e/electron.log','w')
    proc=subprocess.Popen(['xvfb-run','-a','/home/claude/build/erun/node_modules/electron/dist/electron','/home/claude/jpegli-studio','--no-sandbox','--remote-debugging-port=9334'],env=env,stdout=log,stderr=subprocess.STDOUT)
    for _ in range(40):
        time.sleep(0.5)
        try:
            import urllib.request; urllib.request.urlopen('http://127.0.0.1:9334/json/version'); break
        except Exception: pass
    async with async_playwright() as p:
        b=await p.chromium.connect_over_cdp('http://127.0.0.1:9334')
        pg=b.contexts[0].pages[0]
        errs=[]; pg.on('pageerror',lambda e: errs.append(str(e))); pg.on('console',lambda m: m.type=='error' and errs.append(m.text))
        pg.on('dialog',lambda d: asyncio.ensure_future(d.accept()))
        await pg.wait_for_timeout(1500)
        await pg.reload(); await pg.wait_for_timeout(1500)
        check('UI script loads without errors', not errs, errs)
        # Add images
        await pg.click('#addFiles'); await pg.wait_for_timeout(800)
        n=await pg.evaluate("document.querySelectorAll('#rows tr').length"); check('Add images adds files', n==3, n)
        # Add folder (recursive, unicode, corrupt, dedupe)
        await pg.click('#addFolder'); await pg.wait_for_timeout(1000)
        names=await pg.evaluate("[...document.querySelectorAll('#rows .fname')].map(e=>e.textContent)")
        check('Add folder adds recursively, deduplicated', len(names)==10, f'{len(names)} rows')
        check('Unicode path listed', 'çiçek ü.jpg' in names)
        # drop path (same code path as drag-drop: expand + addFiles)
        await pg.evaluate("API.expand(['/tmp/e2e/batch2']).then(addFiles)"); await pg.wait_for_timeout(800)
        n=await pg.evaluate("document.querySelectorAll('#rows tr').length"); check('Drop-path (expand+addFiles) adds folder', n==17, n)
        # remove large + a* for first run (keep in list but test later): run optimize on all
        t=time.time(); await pg.click('#start')
        for _ in range(900):
            await pg.wait_for_timeout(1000)
            st=await pg.evaluate("files.map(f=>f.status)")
            if not await pg.evaluate("running"): break
        dt=time.time()-t
        st=await pg.evaluate("files.map(f=>({n:f.path.split('/').pop(),s:f.status,e:f.result&&f.result.error,w:f.result&&f.result.winner&&f.result.winner.label,k:f.result&&f.result.keptOriginal}))")
        print(json.dumps(st,ensure_ascii=False)); 
        bad={'garbage.jpg','zero.jpg','fake.heic','truncated.jpg'}
        check('Corrupt files fail gracefully', all(x['s']=='error' for x in st if x['n'] in bad), [x for x in st if x['n'] in bad])
        check('All valid files processed', all(x['s']=='done' for x in st if x['n'] not in bad|{'truncated.jpg'}), dt)
        trunc=[x for x in st if x['n']=='truncated.jpg'][0]; check('Truncated JPEG refused with clear message', trunc['s']=='error' and 'truncated' in (trunc['e'] or ''), trunc)
        outs=sorted(os.listdir('/tmp/e2e/in/compressed')) if os.path.exists('/tmp/e2e/in/compressed') else []
        check('Outputs written next to originals (valid files only)', set(outs)=={'coffee.png','iPhone6.jpg','nikon.jpg','rotated.jpg','small.heic'}, outs)
        check('Unicode output written', os.path.exists('/tmp/e2e/in/Fotoğraflar şğüİ/compressed'), os.listdir('/tmp/e2e/in/Fotoğraflar şğüİ'))
        stats=await pg.evaluate("[document.getElementById('bSaved').textContent, document.getElementById('bState').textContent, document.getElementById('aImages').textContent]")
        check('Batch + all-time stats populated', stats[1]=='finished' and stats[0]!='—', stats)
        # metadata
        m=subprocess.run(['exiftool','-s','-s','-s','-Model','-GPSLatitude','-Orientation','/tmp/e2e/in/compressed/iPhone6.jpg','/tmp/e2e/in/compressed/rotated.jpg'],capture_output=True,text=True).stdout
        check('Metadata preserved, rotated photo upright', 'iPhone 6' in m and 'Rotate 90 CW' not in m and m.count('Horizontal (normal)') == 2, m.replace('\n',' | '))
        # 1.4: settings sliders, undo button, undo removes the outputs
        await pg.wait_for_timeout(600)
        ui=await pg.evaluate("({s:!!document.getElementById('minSavings')&&!!document.getElementById('skipBelowQuality'),u:!document.getElementById('undo').hidden,ms:S.minSavings,sq:S.skipBelowQuality,th:S.threads,auto:S.threadsAuto})")
        check('Min-saving and quality sliders present with defaults', ui['s'] and ui['ms']==5 and ui['sq']==75, ui)
        check('Parallel jobs set from CPU cores once', ui['auto'] is True and ui['th']>=1, ui)
        check('Undo button shown after a batch', ui['u'], ui)
        before=sorted(os.listdir('/tmp/e2e/in/compressed'))
        await pg.evaluate("window.confirm=()=>true; window.alert=(m)=>{window.__alert=m}")
        await pg.click('#undo'); await pg.wait_for_timeout(2500)
        after=sorted(os.listdir('/tmp/e2e/in/compressed')) if os.path.isdir('/tmp/e2e/in/compressed') else []
        msg=await pg.evaluate("window.__alert||''")
        check('Undo removes the batch outputs, originals stay', len(before)>=5 and len(after)==0 and os.path.exists('/tmp/e2e/in/iPhone6.jpg'), [before,after,msg])
        check('Undo button hidden when nothing is left', await pg.evaluate("document.getElementById('undo').hidden"))
        # Cancellation: clear, add batch2 (large first), start, stop after 3s
        await pg.click('#clear'); await pg.evaluate("API.expand(['/tmp/e2e/batch2']).then(addFiles)"); await pg.wait_for_timeout(500)
        await pg.evaluate("S.threads=1"); await pg.click('#start'); await pg.wait_for_timeout(700); await pg.click('#cancel', timeout=5000)
        t=time.time()
        while await pg.evaluate("running") and time.time()-t<300: await pg.wait_for_timeout(500)
        st=await pg.evaluate("files.map(f=>f.status)")
        check('Stop halts the batch', st.count('queued')>=1, st)
        resp=await pg.evaluate("document.getElementById('start').disabled===false")
        check('App responsive after stop', resp)
        # Single image tab
        await pg.click('#tabs button[data-v=single]'); await pg.click('#sOpen')
        t=time.time()
        while time.time()-t<120:
            await pg.wait_for_timeout(1000)
            if await pg.evaluate("!single.busy && !!single.res"): break
        c=await pg.evaluate("single.res && single.res.candidates.map(c=>c.label)")
        check('Single image analyze returns candidates', bool(c), c)
        await pg.click('#sSaveAs'); await pg.wait_for_timeout(1500)
        check('Single image Save as writes file', any('optimized' in f for f in os.listdir('/tmp/e2e/out')), os.listdir('/tmp/e2e/out'))
        await pg.screenshot(path='/tmp/e2e/single.png')
        await pg.click('#tabs button[data-v=batch]'); await pg.screenshot(path='/tmp/e2e/batch.png')
        check('No renderer errors during run', not errs, errs[:3])
        await b.close()
    proc.terminate(); subprocess.run(['pkill','-f','erun/node_modules/electron']); subprocess.run(['pkill','-f','Xvfb'])
    print('\nSUMMARY', sum(r[1] for r in results), '/', len(results))
asyncio.run(main())
