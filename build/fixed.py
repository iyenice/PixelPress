# Standalone encoders at one fixed setting (what you'd get using Jpegli or MozJPEG directly).
# Env overrides:
#   SAMPLES_DIR       Root samples directory             (default: <repo>/tests/samples)
#   ORIG_DIR          Original photos directory          (default: <SAMPLES_DIR>/original)
#   LIBJXL_TOOLS_DIR  Directory with cjpegli & ppscore   (default: <repo>/bin on Windows, <repo>/out/libjxl/tools elsewhere)
#   CJPEGLI_BIN       Override path to cjpegli binary
#   PPSCORE_BIN       Override path to ppscore binary
#   MOZCJPEG_BIN      Override path to MozJPEG cjpeg binary
#   TUNE_DIR          Output directory for fixed.json    (default: <repo>/out/tune)
#   OUT_JSON          Override path to output JSON file  (default: <TUNE_DIR>/fixed.json)
#   WORK_DIR          Scratch directory for temp outputs (default: <tmpdir>/pixelpress-fixed)
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
EXE = '.exe' if os.name == 'nt' else ''

SAMPLES_DIR = Path(os.environ.get('SAMPLES_DIR', REPO_ROOT / 'tests' / 'samples'))
ORIG_DIR = Path(os.environ.get('ORIG_DIR', SAMPLES_DIR / 'original'))
LIBJXL_TOOLS_DIR = Path(
    os.environ.get(
        'LIBJXL_TOOLS_DIR',
        REPO_ROOT / 'bin' if os.name == 'nt' else REPO_ROOT / 'out' / 'libjxl' / 'tools',
    )
)
CJPEGLI = os.environ.get('CJPEGLI_BIN', str(LIBJXL_TOOLS_DIR / f'cjpegli{EXE}'))
PPSCORE = os.environ.get('PPSCORE_BIN', str(LIBJXL_TOOLS_DIR / f'ppscore{EXE}'))
MOZ_DEFAULT = (
    REPO_ROOT / 'bin' / 'mozcjpeg.exe'
    if os.name == 'nt'
    else REPO_ROOT / 'out' / 'mozjpeg' / 'cjpeg-static'
)
MOZCJPEG = os.environ.get('MOZCJPEG_BIN', str(MOZ_DEFAULT))

TUNE_DIR = Path(os.environ.get('TUNE_DIR', REPO_ROOT / 'out' / 'tune'))
OUT_JSON = Path(os.environ.get('OUT_JSON', TUNE_DIR / 'fixed.json'))
WORK_DIR = Path(os.environ.get('WORK_DIR', Path(tempfile.gettempdir()) / 'pixelpress-fixed'))

if not ORIG_DIR.is_dir():
    print(f'Original photos directory not found: {ORIG_DIR} (set ORIG_DIR or SAMPLES_DIR)', file=sys.stderr)
    sys.exit(2)

OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
WORK_DIR.mkdir(parents=True, exist_ok=True)

files = sorted(os.listdir(ORIG_DIR))[::2]
if OUT_JSON.exists():
    with open(OUT_JSON, 'r', encoding='utf-8') as fh:
        res = json.load(fh)
else:
    res = {}

j_out = str(WORK_DIR / 'j.jpg')
m_out = str(WORK_DIR / 'm.jpg')

for f in files:
    if f in res:
        continue
    src = str(ORIG_DIR / f)
    r = {}
    for _, cmd in [
        ('jpegli_d1.6', [CJPEGLI, src, j_out, '-d', '1.6', '-p', '2']),
        ('mozjpeg_q83', [MOZCJPEG, '-quality', '83', '-optimize', '-progressive', '-outfile', m_out, src]),
    ]:
        subprocess.run(cmd, capture_output=True, check=False)
    p = subprocess.run([PPSCORE, src], input=f'{j_out}\n{m_out}\n', capture_output=True, text=True, check=False)
    lines = [line.split() for line in p.stdout.splitlines() if line.startswith('OK')]
    if len(lines) < 2:
        print(f'WARN scoring failed for {f}: {p.stderr.strip() or p.stdout.strip()}', file=sys.stderr)
        continue
    r['jpegli'] = {'size': os.path.getsize(j_out), 's2': float(lines[0][1]), 'grain': float(lines[0][4])}
    r['mozjpeg'] = {'size': os.path.getsize(m_out), 's2': float(lines[1][1]), 'grain': float(lines[1][4])}
    res[f] = r
    with open(OUT_JSON, 'w', encoding='utf-8') as fh:
        json.dump(res, fh)
    print(f, r, flush=True)

print('DONE')
