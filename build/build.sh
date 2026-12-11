set -e
cd /home/claude/win
# 1) libjpeg-turbo (static) for JPEG decoding
mkdir -p jt && cd jt
cmake /home/claude/src/libjxl/third_party/libjpeg-turbo -DCMAKE_TOOLCHAIN_FILE=/home/claude/win/mingw.cmake -DCMAKE_BUILD_TYPE=Release \
  -DENABLE_SHARED=OFF -DENABLE_STATIC=ON -DWITH_TURBOJPEG=OFF -DCMAKE_INSTALL_PREFIX=/home/claude/win/prefix -DCMAKE_ASM_NASM_COMPILER=nasm > cfg.log 2>&1
make -j2 > make.log 2>&1 && make install > inst.log 2>&1
echo "libjpeg-turbo done"
# 2) libjxl tools (static) with bundled png/zlib/brotli/highway/lcms/skcms
mkdir -p /home/claude/win/jxl && cd /home/claude/win/jxl
cmake /home/claude/src/libjxl -DCMAKE_TOOLCHAIN_FILE=/home/claude/win/mingw.cmake -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF -DJPEGXL_STATIC=ON -DBUILD_TESTING=OFF -DJPEGXL_ENABLE_DEVTOOLS=ON -DJPEGXL_ENABLE_BENCHMARK=OFF \
  -DJPEGXL_ENABLE_DOXYGEN=OFF -DJPEGXL_ENABLE_MANPAGES=OFF -DJPEGXL_ENABLE_OPENEXR=OFF -DJPEGXL_ENABLE_SJPEG=OFF -DJPEGXL_ENABLE_JNI=OFF \
  -DJPEGXL_ENABLE_PLUGINS=OFF -DJPEGXL_BUNDLE_LIBPNG=ON -DJPEGXL_ENABLE_TCMALLOC=OFF -DJPEGXL_ENABLE_VIEWERS=OFF \
  -DJPEG_INCLUDE_DIR=/home/claude/win/prefix/include -DJPEG_LIBRARY=/home/claude/win/prefix/lib/libjpeg.a > cfg.log 2>&1
make -j2 ppscore > make.log 2>&1
echo "ppscore done"; ls -la tools/ppscore.exe
# 3) ppdate.exe (Windows CreationTime helper, supports multi-pair batches)
mkdir -p /home/claude/jpegli-studio/bin
x86_64-w64-mingw32-gcc -O2 -s -static -o /home/claude/jpegli-studio/bin/ppdate.exe /home/claude/jpegli-studio/native/ppdate.c -lshell32
echo "ppdate done"; ls -la /home/claude/jpegli-studio/bin/ppdate.exe
