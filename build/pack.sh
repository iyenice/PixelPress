set -e
cd /home/claude/build
rm -rf out && mkdir -p out/PixelPress
python3 -c "import zipfile;zipfile.ZipFile('electron-win.zip').extractall('out/PixelPress')"
cd out/PixelPress && mv electron.exe PixelPress.exe && rm -f resources/default_app.asar
rm -rf /tmp/appsrc && mkdir -p /tmp/appsrc && cp -r /home/claude/jpegli-studio/src /home/claude/jpegli-studio/package.json /home/claude/jpegli-studio/node_modules /tmp/appsrc/
sed -i '/PIXELPRESS_TEST) module.exports/d' /tmp/appsrc/src/main.js
sed -i 's/^else if (!process.env.PIXELPRESS_TEST) app.whenReady/else app.whenReady/' /tmp/appsrc/src/main.js
sed -i 's/^const BINMAP = .*$/const BINMAP = null;/' /tmp/appsrc/src/main.js
node /home/claude/build/node_modules/@electron/asar/bin/asar.mjs pack /tmp/appsrc resources/app.asar
cp -r /home/claude/jpegli-studio/bin resources/bin
cp /home/claude/build/README.txt . 2>/dev/null || true
cp /home/claude/build/pixelpress.cmd . 2>/dev/null || true
cd /home/claude/build && node setres.mjs out/PixelPress/PixelPress.exe /tmp/appsrc/package.json
rm -f PixelPress-1.0.1-win-x64.zip && (cd out && zip -qr -9 ../PixelPress-1.0.1-win-x64.zip PixelPress)
ls -la PixelPress-1.0.1-win-x64.zip
