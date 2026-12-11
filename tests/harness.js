// Invariant checker: runs the real engine on every file and checks what must always hold.
const Module=require('module');const fs=require('fs');const path=require('path');const os=require('os');const crypto=require('crypto');const {spawnSync}=require('child_process');
const fake={app:{isPackaged:false,whenReady:()=>new Promise(()=>{}),on(){}},BrowserWindow:function(){},ipcMain:{handle(){}},dialog:{},shell:{trashItem:async(p)=>{fs.renameSync(p,p+'.trashed')}},nativeImage:{createFromPath:()=>({isEmpty:()=>true})}};
const o=Module._load;Module._load=function(r,...a){return r==='electron'?fake:o.call(this,r,...a)};
process.env.PIXELPRESS_TEST=1;
let unhandled=[];process.on('unhandledRejection',(e)=>unhandled.push(String(e&&e.stack||e)));
const ROOT=path.resolve(__dirname,'..');
const BIN=process.env.PIXELPRESS_BINMAP?JSON.parse(process.env.PIXELPRESS_BINMAP):{};
const djpegBin=(()=>{if(BIN.djpeg)return BIN.djpeg;const bundled=path.join(ROOT,'bin',process.platform==='win32'?'djpeg.exe':'djpeg');return fs.existsSync(bundled)?bundled:'djpeg';})();
const NULDEV=process.platform==='win32'?'NUL':'/dev/null';
const PYTHON=process.env.PIXELPRESS_PYTHON||(process.platform==='win32'?'python':'python3');
const EXIFTOOL=process.env.PIXELPRESS_EXIFTOOL||'exiftool';
const m=require(path.join(ROOT,'src','main.js'));
const [,,inDir,outDir,speed='instant',mode='folder',limit]=process.argv;
if(!inDir||!outDir){console.error('usage: node tests/harness.js <inDir> <outDir> [speed] [mode] [limit]');process.exit(2);}
const files=fs.readdirSync(inDir).filter(f=>fs.statSync(path.join(inDir,f)).isFile()&&/\.(jpe?g|jfif|png|heic|heif)$/i.test(f)).sort().slice(0,+limit||1e9);
const O={mode:'smart',speed,target:80,formats:{jpegli:true,mozjpeg:true,webp:false,avif:false,jxl:false},compatMargin:10,heicAlwaysConvert:false,autoRotate:true,keepDates:true,threads:2,oxipngLevel:2,outputMode:mode,progressive:true,pngLossy:false};
const sha=(f)=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const ex=(f,t)=>{const r=spawnSync(EXIFTOOL,['-j','-n',...t.map(x=>'-'+x),f],{encoding:'utf8'});try{return JSON.parse(r.stdout)[0]}catch{return{}}};
const upright=(f)=>{const r=spawnSync(PYTHON,['-c','import sys;from PIL import Image,ImageOps;i=ImageOps.exif_transpose(Image.open(sys.argv[1]));print(i.size[0],i.size[1])',f],{encoding:'utf8'});return r.status===0?r.stdout.trim():null};
const fails=[];const stats={ok:0,kept:0,err:0,lossless:0};
const bad=(f,msg)=>{fails.push(f+': '+msg);console.log('  !! '+msg)};
(async()=>{
 for(const f of files){
  let src=path.join(inDir,f);
  if(mode==='overwrite'){const c=path.join(outDir,f);fs.mkdirSync(outDir,{recursive:true});fs.copyFileSync(src,c);fs.chmodSync(c,0o644);src=c;}
  const before=sha(src),size=fs.statSync(src).size;
  const meta=ex(src,['Make','DateTimeOriginal','Orientation','MPImage2','ImageWidth','ImageHeight']);
  const up=/\.(jpe?g|jfif)$/i.test(f)?upright(src):null;
  const tmpBefore=fs.readdirSync(os.tmpdir()).filter(x=>/^pixelpress-/.test(x)).length;
  const t=Date.now();let r;
  try{r=await m.compressOne({path:src,size},O,mode==='folder'?outDir:null,()=>{});}catch(e){bad(f,'THREW '+e.message);continue;}
  const ms=Date.now()-t;
  const line=`${f.slice(0,40).padEnd(40)} ${r.ok?(r.keptOriginal?'kept':(r.lossless?'lossless':'done')):'ERR'} ${size}->${r.newSize||'-'} ${(r.winner&&r.winner.setting)||''} ${ms}ms ${(r.error||(r.errors||[]).join('; ')).slice(0,110)}`;
  console.log(line);
  if(ms>90000)bad(f,'slow '+ms);
  const tmpAfter=fs.readdirSync(os.tmpdir()).filter(x=>/^pixelpress-/.test(x)).length;
  if(tmpAfter>tmpBefore)bad(f,'temp folder left behind');
  if(mode!=='overwrite'&&sha(src)!==before)bad(f,'ORIGINAL CHANGED');
  if(!r.ok){stats.err++;
    if(r.dest&&fs.existsSync(r.dest))bad(f,'error but output written');
    if(fs.readdirSync(outDir).some(x=>x.endsWith('.pixelpress-part')))bad(f,'part file left');
    if(mode==='overwrite'&&!fs.existsSync(src))bad(f,'ORIGINAL GONE after error');
    continue;}
  if(!r.dest||!fs.existsSync(r.dest)){bad(f,'no output file');continue;}
  if(r.keptOriginal){stats.kept++; if(mode==='folder'&&sha(r.dest)!==before)bad(f,'kept but output differs'); continue;}
  stats.ok++; if(r.lossless)stats.lossless++;
  const ns=fs.statSync(r.dest).size;
  if(ns!==r.newSize)bad(f,'reported size wrong');
  if(ns>=size)bad(f,'output not smaller');
  if(/\.jpe?g$/i.test(r.dest)){
    const d=spawnSync(djpegBin,['-outfile',NULDEV,r.dest],{encoding:'utf8'});
    if(d.status!==0||/corrupt|premature|warning/i.test(d.stderr))bad(f,'output does not decode cleanly: '+d.stderr.trim().slice(0,80));
    const a=ex(r.dest,['Make','DateTimeOriginal','Orientation','MPImage2','ImageWidth','ImageHeight']);
    if(meta.Make&&a.Make!==meta.Make)bad(f,'Make lost');
    if(meta.DateTimeOriginal&&a.DateTimeOriginal!==meta.DateTimeOriginal)bad(f,'DateTimeOriginal lost');
    if(up&&!r.lossless&&`${a.ImageWidth} ${a.ImageHeight}`!==up&&!(a.Orientation>1))bad(f,`shape ${a.ImageWidth}x${a.ImageHeight} vs upright ${up}`);
    if(meta.MPImage2&&!a.MPImage2)bad(f,'gain map lost');
    if(a.MPImage2){const g=path.join(outDir,'_gm.jpg');fs.writeFileSync(g,spawnSync(EXIFTOOL,['-b','-MPImage2',r.dest],{maxBuffer:1<<28}).stdout);if(spawnSync(djpegBin,['-outfile',NULDEV,g]).status!==0)bad(f,'gain map broken');fs.rmSync(g);}
  }
  if(mode==='overwrite'&&!fs.existsSync(src+'.trashed')&&r.dest===src)bad(f,'original not in recycle bin');
 }
 if(unhandled.length)fails.push('UNHANDLED: '+unhandled.join(' | ').slice(0,300));
 console.log('\nSTATS',JSON.stringify(stats),'files',files.length);
 console.log('FAILURES',fails.length);fails.forEach(x=>console.log(' - '+x));
 process.exit(0);
})();
