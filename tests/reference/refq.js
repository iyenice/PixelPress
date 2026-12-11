const Module=require('module');const fs=require('fs');const path=require('path');const {execFileSync}=require('child_process');
const fake={app:{isPackaged:false,whenReady:()=>new Promise(()=>{}),on(){}},BrowserWindow:function(){},ipcMain:{handle(){}},dialog:{},shell:{trashItem:async()=>{}},nativeImage:{createFromPath:()=>({isEmpty:()=>true})}};
const o=Module._load;Module._load=function(r,...a){return r==='electron'?fake:o.call(this,r,...a)};
const os=require('os');
const ROOT=path.resolve(__dirname,'..','..');
const BIN=process.env.PIXELPRESS_BINMAP?JSON.parse(process.env.PIXELPRESS_BINMAP):{};
const ssim2Bin=BIN.ssimulacra2||process.env.PIXELPRESS_SSIMULACRA2||(process.platform==='win32'?path.join(ROOT,'bin','ssimulacra2.exe'):'ssimulacra2');
process.env.PIXELPRESS_TEST=1;const m=require(path.join(ROOT,'src','main.js'));
const list=fs.readFileSync(process.argv[2],'utf8').split('\n').filter(Boolean);
let seed=12345;const rnd=()=>(seed=(seed*1103515245+12345)&0x7fffffff)/0x7fffffff;
const pick=list.map(f=>[rnd(),f]).sort((a,b)=>a[0]-b[0]).slice(0,+process.argv[3]).map(x=>x[1]);
const O={mode:'smart',speed:'instant',target:80,formats:{jpegli:true,mozjpeg:true},compatMargin:10,threads:1,progressive:true,outputMode:'folder',minSavings:5,skipBelowQuality:75,autoRotate:false};
(async()=>{const out=[];const t0=Date.now();
for(const p of pick){if(Date.now()-t0>+process.argv[5]*1000)break;
 const r=await m.compressOne({path:p,size:fs.statSync(p).size,rel:''},O,process.env.PIXELPRESS_REFQ_OUT||path.join(os.tmpdir(),'refq'),()=>{});
 if(!r.ok||r.keptOriginal||r.lossless){out.push({f:p,kind:r.ok?(r.keptOriginal?'kept':'lossless'):'error'});continue;}
 let s=null;try{s=+execFileSync(ssim2Bin,[p,r.dest],{encoding:'utf8'}).trim()}catch{}
 out.push({f:p,kind:'optimized',s2:s,save:1-r.newSize/fs.statSync(p).size});try{fs.rmSync(r.dest)}catch{}}
fs.writeFileSync(process.argv[4],JSON.stringify(out));
const s=out.filter(x=>x.s2!=null).map(x=>x.s2).sort((a,b)=>a-b);
console.log(out.length,'sampled,',s.length,'scored: min',s[0].toFixed(1),'5th pct',s[Math.floor(s.length*0.05)].toFixed(1),'median',s[s.length>>1].toFixed(1),'max',s[s.length-1].toFixed(1),'| below 78:',s.filter(x=>x<78).length,'below 75:',s.filter(x=>x<75).length);process.exit(0)})();
