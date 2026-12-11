// Reference-set runner: real engine on every file, invariants checked, one JSON line per file. Resumable.
const Module=require('module');const fs=require('fs');const path=require('path');const os=require('os');const crypto=require('crypto');const {spawnSync}=require('child_process');
const fake={app:{isPackaged:false,whenReady:()=>new Promise(()=>{}),on(){}},BrowserWindow:function(){},ipcMain:{handle(){}},dialog:{},shell:{trashItem:async(p)=>{fs.rmSync(p)}},nativeImage:{createFromPath:()=>({isEmpty:()=>true})}};
const o=Module._load;Module._load=function(r,...a){return r==='electron'?fake:o.call(this,r,...a)};
process.env.PIXELPRESS_TEST=1;
const unhandled=[];process.on('unhandledRejection',(e)=>unhandled.push(String(e&&e.stack||e).slice(0,300)));
const ROOT=path.resolve(__dirname,'..','..');
const BIN=process.env.PIXELPRESS_BINMAP?JSON.parse(process.env.PIXELPRESS_BINMAP):{};
const djpegBin=(()=>{if(BIN.djpeg)return BIN.djpeg;const bundled=path.join(ROOT,'bin',process.platform==='win32'?'djpeg.exe':'djpeg');return fs.existsSync(bundled)?bundled:'djpeg';})();
const NULDEV=process.platform==='win32'?'NUL':'/dev/null';
const m=require(path.join(ROOT,'src','main.js'));
const [,,listFile,outDir,resFile,speed='instant']=process.argv;
const all=fs.readFileSync(listFile,'utf8').split('\n').filter(Boolean);
const done=new Set(fs.existsSync(resFile)?fs.readFileSync(resFile,'utf8').split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l).file}catch{return null}}):[]);
const todo=all.filter(f=>!done.has(f)&&fs.existsSync(f));
const O={mode:'smart',speed,target:80,formats:{jpegli:true,mozjpeg:true,webp:false,avif:false,jxl:false},compatMargin:10,heicAlwaysConvert:false,autoRotate:true,keepDates:true,threads:2,oxipngLevel:2,outputMode:'folder',progressive:true,pngLossy:false,minSavings:5,skipBelowQuality:75,keepStructure:false};
const sha=(f)=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const tmpCount=()=>fs.readdirSync(os.tmpdir()).filter(x=>/^pixelpress-/.test(x)).length;
(async()=>{
 fs.mkdirSync(outDir,{recursive:true});
 const CH=24;const t00=Date.now();
 for(let c=0;c<todo.length;c+=CH){
  const chunk=todo.slice(c,c+CH).map(p=>({path:p,size:fs.statSync(p).size,rel:''}));
  const pre=chunk.map(f=>{const b=fs.readFileSync(f.path);let d=null,ori=1,mk=null,gm=false,q=null,samp=null;
    try{d=m.imageDims(b.subarray(0,262144))}catch{} try{ori=m.jpegOrientation(b)}catch{} try{mk=m.exifMake(m.metaSegmentsFromJpeg(b)||[])}catch{} try{const x=m.extractMpf(b);gm=!!(x&&!x.invalid)}catch{} try{q=m.jpegQuality(b)}catch{} try{samp=m.jpegSampling(b)}catch{}
    return {sha:crypto.createHash('sha256').update(b).digest('hex'),d,ori,mk,gm,q,samp,isJpg:b[0]===0xff&&b[1]===0xd8};});
  const t0=Date.now();const tmp0=tmpCount();const res=new Array(chunk.length);let threw=null;
  try{await m.runBatch(chunk,O,outDir,(d)=>{if(d.status==='done'||d.status==='error')res[d.idx]=d;});}catch(e){threw=String(e&&e.message||e)}
  const ms=Date.now()-t0;const lines=[];
  chunk.forEach((f,i)=>{const r=res[i]||{ok:false,error:threw||'no result'};const p=pre[i];const fl=[];
    if(threw)fl.push('BATCH THREW '+threw);
    let origOk=true;try{origOk=sha(f.path)===p.sha}catch{origOk=false} if(!origOk)fl.push('ORIGINAL CHANGED');
    const kind=!r.ok?'error':r.keptOriginal?'kept':r.lossless?'lossless':'optimized';
    if(r.ok){
      if(!r.dest||!fs.existsSync(r.dest))fl.push('no output file');
      else{const ns=fs.statSync(r.dest).size;
        if(ns!==r.newSize)fl.push('reported size wrong');
        if(kind==='kept'){ if(sha(r.dest)!==p.sha)fl.push('kept but output differs'); }
        else{
          if(ns>=f.size)fl.push('output not smaller');
          if(/\.jpe?g$/i.test(r.dest)){
            const dj=spawnSync(djpegBin,['-scale','1/8','-outfile',NULDEV,r.dest],{encoding:'utf8'});
            if(dj.status!==0||/corrupt|premature|warning|invalid|bogus/i.test(dj.stderr))fl.push('output does not decode cleanly');
            const ob=fs.readFileSync(r.dest);const od=m.imageDims(ob.subarray(0,262144));const oo=m.jpegOrientation(ob);
            if(p.d&&od){const swap=p.ori>=5&&p.ori<=8&&oo===1&&kind!=='lossless';const ew=swap?p.d.h:p.d.w,eh=swap?p.d.w:p.d.h;if(od.w!==ew||od.h!==eh)fl.push(`shape ${od.w}x${od.h} expected ${ew}x${eh}`);}
            if(p.mk){let mk2=null;try{mk2=m.exifMake(m.metaSegmentsFromJpeg(ob)||[])}catch{} if(mk2!==p.mk)fl.push('camera maker lost');}
            if(p.gm){let g2=false;try{const x=m.extractMpf(ob);g2=!!(x&&!x.invalid)}catch{} if(!g2)fl.push('gain map lost');}
          }
        }
        try{fs.rmSync(r.dest,{force:true})}catch{}
      }
    } else { if(r.dest&&fs.existsSync(r.dest)){fl.push('error but output written');} }
    lines.push(JSON.stringify({file:f.path,size:f.size,kind,newSize:r.ok?r.newSize:null,setting:r.winner?r.winner.label+' '+r.winner.setting:null,note:(r.error||(r.errors||[]).join('; ')).slice(0,160),w:p.d&&p.d.w,h:p.d&&p.d.h,ori:p.ori,make:p.mk,gm:p.gm,q:p.q,samp:p.samp,chunkMs:ms,n:chunk.length,flags:fl}));
  });
  if(tmpCount()>tmp0)lines.push(JSON.stringify({file:'(chunk '+c+')',kind:'meta',flags:['temp folder left behind']}));
  try{for(const x of fs.readdirSync(outDir))if(/pixelpress-part/.test(x))lines.push(JSON.stringify({file:'(chunk '+c+')',kind:'meta',flags:['part file left: '+x]}));}catch{}
  fs.appendFileSync(resFile,lines.join('\n')+'\n');
  try{for(const x of fs.readdirSync(outDir))fs.rmSync(path.join(outDir,x),{recursive:true,force:true})}catch{}
 }
 if(unhandled.length)fs.appendFileSync(resFile,JSON.stringify({file:'(process)',kind:'meta',flags:['UNHANDLED: '+unhandled.join(' | ')]})+'\n');
 console.log('finished',todo.length,'files in',((Date.now()-t00)/1000).toFixed(0),'s');process.exit(0);
})();
