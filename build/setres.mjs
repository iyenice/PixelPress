import * as ResEdit from 'resedit';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const exePath = process.argv[2];
if (!exePath) { console.error('Usage: node setres.mjs <path-to-exe> [package.json]'); process.exit(2); }
const pkgPath = process.argv[3] || path.resolve(here, '..', 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const vParts = String(pkg.version || '0.0.0').split('.').map((n) => parseInt(n, 10) || 0);
while (vParts.length < 4) vParts.push(0);
const [maj, min, pat, rev] = vParts;

const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);
const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(here, 'icon.ico')));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const gid = groups.length ? groups[0].id : 1, lang = groups.length ? groups[0].lang : 1033;
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, gid, lang, ico.icons.map(i => i.data));
const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
vi.setStringValues({ lang: 1033, codepage: 1200 }, {
  FileDescription: 'PixelPress', ProductName: 'PixelPress', CompanyName: 'Ilker Yenice',
  OriginalFilename: 'PixelPress.exe', InternalName: 'PixelPress', LegalCopyright: '© 2026 Ilker Yenice',
});
vi.setFileVersion(maj, min, pat, rev, 1033); vi.setProductVersion(maj, min, pat, rev, 1033);
vi.outputToResourceEntries(res.entries);
res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));
console.log(`ok (${maj}.${min}.${pat}.${rev})`);
