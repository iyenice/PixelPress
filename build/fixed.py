# Standalone encoders at one fixed setting (what you'd get using Jpegli or MozJPEG directly).
import os, subprocess, json, sys
O='/mnt/user-data/uploads/PixelPress-samples/original'
T='/home/claude/src/libjxl/b/tools'; MZ='/home/claude/src/mozjpeg/b/cjpeg-static'
files=sorted(os.listdir(O))[::2]
out='/home/claude/tune/fixed.json'; res=json.load(open(out)) if os.path.exists(out) else {}
os.makedirs('/tmp/fixed',exist_ok=True)
for f in files:
    if f in res: continue
    src=os.path.join(O,f); r={}
    for name,cmd in [('jpegli_d1.6',[T+'/cjpegli',src,'/tmp/fixed/j.jpg','-d','1.6','-p','2']),('mozjpeg_q83',[MZ,'-quality','83','-optimize','-progressive','-outfile','/tmp/fixed/m.jpg',src])]:
        subprocess.run(cmd,capture_output=True)
    p=subprocess.run([T+'/ppscore',src],input='/tmp/fixed/j.jpg\n/tmp/fixed/m.jpg\n',capture_output=True,text=True)
    L=[l.split() for l in p.stdout.splitlines() if l.startswith('OK')]
    r['jpegli']={'size':os.path.getsize('/tmp/fixed/j.jpg'),'s2':float(L[0][1]),'grain':float(L[0][4])}
    r['mozjpeg']={'size':os.path.getsize('/tmp/fixed/m.jpg'),'s2':float(L[1][1]),'grain':float(L[1][4])}
    res[f]=r; json.dump(res,open(out,'w')); print(f, r, flush=True)
print('DONE')
