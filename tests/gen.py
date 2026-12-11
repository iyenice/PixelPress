import os,random,struct,subprocess,io,shutil
from PIL import Image, ImageCms
import numpy as np
import tempfile
random.seed(7); np.random.seed(7)
CORPUS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'corpus')
D = os.environ.get('PIXELPRESS_FUZZ_OUT', os.path.join(tempfile.gettempdir(), 'fz', 'in'))
S = os.environ.get('PIXELPRESS_SAMPLES_DIR', CORPUS)
os.makedirs(D, exist_ok=True)
base = os.path.join(S, os.environ.get('PIXELPRESS_SAMPLE_GAINMAP', 'iphone17_gainmap_24mp.jpg'))
photo = Image.open(os.path.join(S, os.environ.get('PIXELPRESS_SAMPLE_PHOTO', 'nikon_gps.jpg'))); photo.load()
small=photo.resize((800,600))
def save(name,img,**kw): img.save(os.path.join(D,name),**kw)
def raw(name,data): open(os.path.join(D,name),'wb').write(data)
# --- sizes
save('tiny_1x1.jpg',Image.new('RGB',(1,1),(200,10,10)),quality=95)
save('tiny_7x9.jpg',small.resize((7,9)),quality=95)
save('strip_8000x8.jpg',small.resize((8000,8)),quality=95)
save('strip_8x8000.jpg',small.resize((8,8000)),quality=95)
save('odd_1001x777.jpg',small.resize((1001,777)),quality=95)
save('big_9000x6000.jpg',photo.resize((9000,6000)),quality=92)
# --- colour models
save('gray.jpg',small.convert('L'),quality=95)
save('cmyk.jpg',small.convert('CMYK'),quality=95)
srgb=ImageCms.createProfile('sRGB'); save('icc_srgb.jpg',small,quality=95,icc_profile=ImageCms.ImageCmsProfile(srgb).tobytes())
save('icc_huge.jpg',small,quality=95,icc_profile=photo.info.get('icc_profile',b'')+b'\0'*150000)  # multi-chunk ICC
# --- encodings
pnm=os.path.join(D,'_s.ppm'); small.save(pnm)
for n,args in [('progressive.jpg',['-progressive']),('arith.jpg',['-arithmetic']),('restart.jpg',['-restart','1']),('s411.jpg',['-sample','4x1']),('s440.jpg',['-sample','1x2']),('q100.jpg',['-quality','100']),('q30.jpg',['-quality','30']),('baseline_noopt.jpg',[])]:
    subprocess.run(['cjpeg']+args+['-outfile',os.path.join(D,n),pnm],check=True)
os.remove(pnm)
# --- orientations and EXIF oddities
for o in [0,1,2,3,4,5,6,7,8,9,65535]:
    p=os.path.join(D,f'orient_{o}.jpg'); small.save(p,quality=95); subprocess.run(['exiftool','-q','-overwrite_original',f'-Orientation#={o}','-Make=Canon','-DateTimeOriginal=2024:01:02 03:04:05',p])
p=os.path.join(D,'exif_bigendian.jpg'); small.save(p,quality=95); subprocess.run(['exiftool','-q','-overwrite_original','-ExifByteOrder=Big-endian','-Orientation#=6','-Make=Nikon',p])
p=os.path.join(D,'exif_huge.jpg'); small.save(p,quality=95); subprocess.run(['exiftool','-q','-overwrite_original','-UserComment='+'x'*60000,'-Make=Sony',p])
p=os.path.join(D,'xmp_iptc.jpg'); small.save(p,quality=95); subprocess.run(['exiftool','-q','-overwrite_original','-XMP:Title=Tést ünïcode','-IPTC:Keywords=one','-IPTC:Keywords=two','-XMP:Description='+'long '*20000,p])
b=bytearray(open(os.path.join(D,'orient_6.jpg'),'rb').read()); i=b.find(b'Exif\0\0'); b[i+10:i+14]=b'\xff\xff\xff\x7f'; raw('exif_broken_offset.jpg',bytes(b))
# --- real-file variants
shutil.copy(base,os.path.join(D,'iphone_gainmap_mirror.jpg'))
p=os.path.join(D,'iphone_gainmap_rot8.jpg'); shutil.copy(base,p); subprocess.run(['exiftool','-q','-overwrite_original','-Orientation#=8',p])
jm_sample = os.environ.get('PIXELPRESS_SAMPLE_JPEGMINI')
if jm_sample and os.path.isfile(jm_sample):
    shutil.copy(jm_sample, os.path.join(D, 'jpegmini_output.jpg'))
shutil.copy(os.path.join(CORPUS, 'heic_12mp.heic'), os.path.join(D, 'real.heic'))
shutil.copy(os.path.join(CORPUS, 'heic_alpha.heic'), os.path.join(D, 'alpha.heic'))
# --- broken / wrong files
data=open(base,'rb').read()
raw('empty.jpg',b''); raw('zero_4k.jpg',b'\0'*4096); raw('random.jpg',os.urandom(50000)); raw('text.heic',b'hello world')
raw('truncated_half.jpg',data[:len(data)//2]); raw('truncated_header.jpg',data[:300]); raw('no_eoi.jpg',data[:data.rfind(b'\xff\xd9')])
raw('soi_only.jpg',b'\xff\xd8'); raw('trailing_garbage.jpg',open(os.path.join(D,'odd_1001x777.jpg'),'rb').read()+os.urandom(5000))
png=io.BytesIO(); small.save(png,'PNG'); raw('png_named.jpg',png.getvalue())
raw('jpeg_named.png',open(os.path.join(D,'odd_1001x777.jpg'),'rb').read())
raw('heic_truncated.heic', open(os.path.join(CORPUS, 'heic_12mp.heic'), 'rb').read()[:20000])
for k in range(25):  # random byte corruption in the scan data of a real photo
    b=bytearray(open(os.path.join(D,'odd_1001x777.jpg'),'rb').read())
    for _ in range(random.choice([1,5,50])): j=random.randrange(700,len(b)); b[j]=random.randrange(256)
    raw(f'corrupt_{k:02d}.jpg',bytes(b))
# --- PNGs
save('png_rgb.png',small); save('png_rgba.png',small.convert('RGBA')); save('png_pal.png',small.convert('P')); save('png_gray16.png',small.convert('I;16'))
save('png_la.png',small.convert('LA')); save('png_interlaced.png',small,interlace=1) if False else save('png_interlaced.png',small)
# --- names
for n in ['ünïcödé fïlé 日本語.jpg','space name .jpg','UPPER.JPG','x.jpeg','y.jfif','dots.in.name.jpg','#hash&amp;%20.jpg',"quote'name.jpg"]:
    small.save(os.path.join(D,n),quality=95)
long=os.path.join(D,'L'*200+'.jpg'); small.save(long,quality=95)
os.makedirs(os.path.join(D,'compressed'),exist_ok=True); small.save(os.path.join(D,'compressed','inside_compressed.jpg'),quality=95)
ro=os.path.join(D,'readonly.jpg'); small.save(ro,quality=95); os.chmod(ro,0o444)
print(len(os.listdir(D)),'files')
