import json,sys,collections
rows=[json.loads(l) for l in open(sys.argv[1]) if l.strip()]
meta=[r for r in rows if r['kind']=='meta']; rows=[r for r in rows if r['kind']!='meta']
k=collections.Counter(r['kind'] for r in rows); print(len(rows),'files',dict(k))
opt=[r for r in rows if r['kind'] in('optimized','lossless')]
b=sum(r['size'] for r in rows); a=sum((r['newSize'] if r['newSize'] else r['size']) for r in rows)
print(f"total {b/1e6:.0f} MB -> {a/1e6:.0f} MB ({100*(1-a/b):.1f}% saved)")
if opt:
    s=sorted(100*(1-r['newSize']/r['size']) for r in opt); print(f"per optimized file: median {s[len(s)//2]:.0f}%, min {s[0]:.0f}%, max {s[-1]:.0f}%")
fl=[r for r in rows if r['flags']]+meta
print('FLAGGED',len(fl))
c=collections.Counter(f.split(' ')[0]+' '+' '.join(f.split(' ')[1:3]) for r in fl for f in r['flags'])
for x,n in c.most_common(12): print('  ',n,x)
for r in fl[:int(sys.argv[2]) if len(sys.argv)>2 else 8]: print('   -',r['file'].split('/')[-1][:50],r.get('kind'),r['flags'],(r.get('note') or '')[:80])
e=collections.Counter((r['note'] or '')[:70] for r in rows if r['kind']=='error')
print('ERRORS by message:'); [print('  ',n,x) for x,n in e.most_common(12)]
kn=collections.Counter((r['note'] or '')[:70] for r in rows if r['kind']=='kept')
print('KEPT by reason:'); [print('  ',n,x) for x,n in kn.most_common(8)]
t=sum(r['chunkMs']/r['n'] for r in rows); print(f"time {t/1000:.0f} s, {t/len(rows):.0f} ms/file")
mk=collections.Counter((r.get('make') or 'none').split()[0].upper() for r in rows); print('makers',len(mk),mk.most_common(14))
