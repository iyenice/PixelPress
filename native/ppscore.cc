// ppscore - PixelPress perceptual scoring server.
//
// Decodes the reference image ONCE, prepares it once (linear sRGB transform,
// Butteraugli reference state), then scores any number of candidates read as
// file paths from stdin, one per line. For each candidate it prints one line:
//
//   OK <ssimulacra2> <butteraugli_max> <butteraugli_3norm> <grain_p10> <grain_lowfrac> <ms>
//   ERR <message>
//
// grain_p10:     10th percentile, over noisy tiles, of (candidate HF energy /
//                original HF energy). 1.0 = grain fully kept; 0.5 = half lost.
// grain_lowfrac: fraction of noisy tiles that kept < 60% of their grain.
// These catch the "plastic / smoothed" look that SSIMULACRA2 under-penalises.
//
// Usage: ppscore <reference> [--no-butteraugli]
#include <jxl/cms.h>
#include <jxl/cms_interface.h>
#include <jxl/memory_manager.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <memory>
#include <string>
#include <vector>

#include "lib/extras/codec.h"
#include "lib/extras/metrics.h"
#include "lib/jxl/base/span.h"
#include "lib/jxl/base/status.h"
#include "lib/jxl/butteraugli/butteraugli.h"
#include "lib/jxl/codec_in_out.h"
#include "lib/jxl/color_encoding_internal.h"
#include "lib/jxl/enc_butteraugli_comparator.h"
#include "lib/jxl/enc_comparator.h"
#include "lib/jxl/enc_image_bundle.h"
#include "lib/jxl/image.h"
#include "tools/file_io.h"
#include "tools/no_memory_manager.h"
#include "tools/ssimulacra2.h"

struct Ssim2Reference;
extern bool g_ppssim_lowmem;
Ssim2Reference* PrepareSsim2ReferenceRaw(const jxl::ImageBundle& orig);
void FreeSsim2Reference(Ssim2Reference* r);
jxl::StatusOr<Msssim> ComputeSSIMULACRA2Cached(const Ssim2Reference& ref, const jxl::ImageBundle& dist);
jxl::StatusOr<Msssim> ComputeSSIMULACRA2CachedInPlace(const Ssim2Reference& ref, jxl::ImageBundle& dist, int threads);

namespace {

using jxl::CodecInOut;
using jxl::ImageBundle;
using jxl::ImageF;

bool Load(const std::string& path, CodecInOut* io) {
  if (path.empty() || !io) return false;
  std::vector<uint8_t> encoded;
  if (!jpegxl::tools::ReadFile(path.c_str(), &encoded) || encoded.empty()) return false;
  if (!jxl::SetFromBytes(jxl::Bytes(encoded), jxl::extras::ColorHints(), io)) return false;
  return io->xsize() > 0 && io->ysize() > 0 && io->Main().HasColor();
}

// Per-tile high-frequency (grain/texture) energy of the luma of an image in
// its native (gamma) encoding: std-dev of (Y - 3x3 box blur(Y)).
std::vector<float> TileHF(const ImageBundle& ib, size_t tile) {
  if (tile == 0 || !ib.HasColor()) return {};
  const jxl::Image3F& c = ib.color();
  const size_t W = c.xsize(), H = c.ysize();
  if (W < tile || H < tile || W < 3 || H < 3) return {};
  const size_t tx = W / tile, ty = H / tile;
  const bool gray = ib.IsGray();
  std::vector<float> out(tx * ty, 0.f);
  std::vector<float> y0(W), y1(W), y2(W);
  auto luma = [&](size_t y, std::vector<float>& dst) {
    const float* r = c.ConstPlaneRow(0, y);
    if (gray) {
      std::memcpy(dst.data(), r, W * sizeof(float));
      return;
    }
    const float* g = c.ConstPlaneRow(1, y);
    const float* b = c.ConstPlaneRow(2, y);
    for (size_t x = 0; x < W; ++x) dst[x] = 0.2126f * r[x] + 0.7152f * g[x] + 0.0722f * b[x];
  };
  std::vector<double> s1(tx * ty, 0.0), s2(tx * ty, 0.0);
  std::vector<int> n(tx * ty, 0);
  for (size_t y = 1; y + 1 < ty * tile && y + 1 < H; ++y) {
    luma(y - 1, y0); luma(y, y1); luma(y + 1, y2);
    const size_t row = y / tile;
    if (row >= ty) break;
    for (size_t x = 1; x + 1 < tx * tile && x + 1 < W; ++x) {
      float blur = (y0[x - 1] + y0[x] + y0[x + 1] + y1[x - 1] + y1[x] + y1[x + 1] +
                    y2[x - 1] + y2[x] + y2[x + 1]) / 9.f;
      float hf = y1[x] - blur;
      size_t t = row * tx + x / tile;
      s1[t] += hf; s2[t] += double(hf) * hf; n[t]++;
    }
  }
  for (size_t t = 0; t < out.size(); ++t) {
    if (n[t] > 1) {
      double m = s1[t] / n[t];
      out[t] = float(std::sqrt(std::max(0.0, s2[t] / n[t] - m * m)));
    }
  }
  return out;
}

// Copy a rectangle of an ImageBundle (same colour encoding) into a new bundle.
std::unique_ptr<ImageBundle> Crop(const ImageBundle& src, const jxl::ImageMetadata* meta,
                                  size_t x0, size_t y0, size_t w, size_t h) {
  if (!src.HasColor() || !meta || w == 0 || h == 0) return nullptr;
  if (x0 > src.xsize() || y0 > src.ysize() || w > src.xsize() - x0 || h > src.ysize() - y0) return nullptr;
  JxlMemoryManager* mm = jpegxl::tools::NoMemoryManager();
  auto c = jxl::Image3F::Create(mm, w, h);
  if (!c.ok()) return nullptr;
  jxl::Image3F img = std::move(c).value_();
  const bool gray = src.IsGray();
  for (size_t ch = 0; ch < 3; ++ch) {
    const size_t src_ch = gray ? 0 : ch;
    for (size_t y = 0; y < h; ++y)
      std::memcpy(img.PlaneRow(ch, y), src.color().ConstPlaneRow(src_ch, y0 + y) + x0, w * sizeof(float));
  }
  auto ib = jxl::make_unique<ImageBundle>(mm, meta);
  if (!ib->SetFromImage(std::move(img), src.c_current())) return nullptr;
  return ib;
}

struct Rect { size_t x, y, w, h; };

// Localized artifact check: up to 4 crops of <=1024x1024 - the two with the
// least grain kept and the two most textured - scored with Butteraugli.
std::vector<Rect> PickCrops(size_t W, size_t H, size_t tile, const std::vector<float>& hf0,
                            const std::vector<float>& hf1) {
  if (W == 0 || H == 0) return {};
  const size_t B = 1024;
  if (W <= B && H <= B) return {{0, 0, W, H}};
  const size_t tx = tile ? W / tile : 0, ty = tile ? H / tile : 0;
  const bool have_hf = tile > 0 && tx > 0 && ty > 0 &&
                       hf0.size() >= tx * ty && hf1.size() >= tx * ty;
  struct Cand { size_t x, y; double ratio, tex; };
  std::vector<Cand> cs;
  const size_t step = B / 2;
  for (size_t y = 0; (H >= B && y <= H - B) || (y == 0 && H < B); y += step) {
    for (size_t x = 0; (W >= B && x <= W - B) || (x == 0 && W < B); x += step) {
      double sr = 0, st = 0; int n = 0, nt = 0;
      if (have_hf) {
        const size_t y_end = std::min(ty, (y + std::min(B, H - y)) / tile);
        const size_t x_end = std::min(tx, (x + std::min(B, W - x)) / tile);
        for (size_t yy = y / tile; yy < y_end; ++yy)
          for (size_t xx = x / tile; xx < x_end; ++xx) {
            float a = hf0[yy * tx + xx];
            st += a; nt++;
            if (a > 0.004f) { sr += hf1[yy * tx + xx] / a; n++; }
          }
      }
      cs.push_back({x, y, n ? sr / n : 1.0, nt ? st / nt : 0});
      if (W < B) break;
    }
    if (H < B) break;
  }
  std::vector<Rect> out;
  auto overlaps = [&](size_t x, size_t y) {
    for (auto& r : out) if (x < r.x + r.w && r.x < x + B && y < r.y + r.h && r.y < y + B) return true;
    return false;
  };
  auto take = [&](std::vector<Cand> v, int n) {
    for (auto& c : v) { if (n == 0) break; if (!overlaps(c.x, c.y)) { out.push_back({c.x, c.y, std::min(B, W - c.x), std::min(B, H - c.y)}); n--; } }
  };
  auto byRatio = cs; std::sort(byRatio.begin(), byRatio.end(), [](const Cand& a, const Cand& b) { return a.ratio < b.ratio; });
  auto byTex = cs; std::sort(byTex.begin(), byTex.end(), [](const Cand& a, const Cand& b) { return a.tex > b.tex; });
  take(byRatio, 2); take(byTex, 2);
  return out;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 2) {
    fprintf(stderr, "Usage: %s reference [--no-butteraugli]\n", argv[0]);
    return 1;
  }
  bool use_ba = true;
  int threads = 0;
  int lowmem = -1;  // -1 auto
  for (int i = 2; i < argc; ++i) {
    if (std::strcmp(argv[i], "--no-butteraugli") == 0) use_ba = false;
    if (std::strcmp(argv[i], "--threads") == 0 && i + 1 < argc) threads = std::atoi(argv[++i]);
    if (std::strcmp(argv[i], "--lowmem") == 0) lowmem = 1;
    if (std::strcmp(argv[i], "--highmem") == 0) lowmem = 0;
  }
  JxlMemoryManager* mm = jpegxl::tools::NoMemoryManager();
  const JxlCmsInterface& cms = *JxlGetDefaultCms();

  CodecInOut ref{mm};
  if (!Load(argv[1], &ref)) {
    printf("ERR cannot decode reference\n");
    fflush(stdout);
    return 2;
  }
  const bool alpha = ref.Main().HasAlpha();

  jxl::ButteraugliParams params;
  params.hf_asymmetry = 1.0f;
  params.xmul = 1.0f;
  params.intensity_target = 80.f;
  // Memory-aware mode: above ~16 MP, one worker, sigma1 recomputed, and the decoded
  // original is released after setup (re-read only for the final Butteraugli check).
  const double mp = double(ref.xsize()) * ref.ysize() / 1e6;
  if (lowmem < 0) lowmem = mp > 16 ? 1 : 0;
  g_ppssim_lowmem = lowmem == 1;
  if (threads <= 0) threads = lowmem ? 1 : 3;
  threads = std::max(1, std::min(3, threads));
  std::unique_ptr<Ssim2Reference, void (*)(Ssim2Reference*)> sref(
      alpha ? nullptr : PrepareSsim2ReferenceRaw(ref.Main()), FreeSsim2Reference);
  const size_t kTile = 32;
  const std::vector<float> hf0 = TileHF(ref.Main(), kTile);
  const size_t refW = ref.xsize(), refH = ref.ysize();
  const std::string refPath = argv[1];
  std::unique_ptr<CodecInOut> refHold;  // decoded original, kept only when needed
  if (lowmem && !alpha && sref) {
    ref.Main().RemoveColor();  // free ~3 planes of float
  }
  auto refMain = [&]() -> const ImageBundle* {
    if (ref.Main().HasColor()) return &ref.Main();
    if (!refHold) { refHold = jxl::make_unique<CodecInOut>(mm); if (!Load(refPath, refHold.get())) { refHold.reset(); return nullptr; } }
    return &refHold->Main();
  };
  printf("READY %zu %zu\n", refW, refH);
  fflush(stdout);

  std::string line;
  while (std::getline(std::cin, line)) {
    while (!line.empty() && (line.back() == '\r' || line.back() == '\n')) line.pop_back();
    if (line.empty()) continue;
    if (line == "quit") break;
    // "BA <path>" requests Butteraugli as well (used for final validation only).
    bool want_ba = false;
    if (line.rfind("BA ", 0) == 0) { want_ba = true; line = line.substr(3); }
    auto t0 = std::chrono::steady_clock::now();
    CodecInOut cand{mm};
    if (!Load(line, &cand)) { printf("ERR cannot decode candidate\n"); fflush(stdout); continue; }
    if (cand.xsize() != refW || cand.ysize() != refH) {
      printf("ERR size mismatch\n"); fflush(stdout); continue;
    }
    const bool cand_alpha = cand.Main().HasAlpha();
    // Grain first (needs the candidate in its original encoding).
    std::vector<float> hf1 = TileHF(cand.Main(), kTile);
    std::vector<float> ratios;
    const size_t ntiles = std::min(hf0.size(), hf1.size());
    for (size_t t = 0; t < ntiles; ++t) {
      if (hf0[t] > 0.004f) ratios.push_back(hf1[t] / hf0[t]);
    }
    double p10 = 1.0, lowfrac = 0.0;
    if (!ratios.empty()) {
      std::vector<float> rs = ratios;
      std::sort(rs.begin(), rs.end());
      p10 = rs[rs.size() / 10];
      size_t low = 0;
      for (float r : rs) if (r < 0.6f) low++;
      lowfrac = double(low) / rs.size();
    }
    // Localized Butteraugli on the riskiest crops (before the in-place transform).
    float ba = -1.f; double ba3 = -1.0; size_t wx = 0, wy = 0;
    if (want_ba && use_ba && !alpha && !cand_alpha && refW >= 8 && refH >= 8) {
      const ImageBundle* R = refMain();
      if (R && R->HasColor()) {
        jxl::ImageMetadata meta0 = *R->metadata(), meta1 = *cand.Main().metadata();
        jxl::ImageMetadata rgbMeta0 = meta0, rgbMeta1 = meta1;
        // Grey images stay grey (linear): a grey -> RGB transform is refused by the colour
        // management, which silently skipped the Butteraugli check for black-and-white photos.
        const bool g0 = R->IsGray(), g1 = cand.Main().IsGray();
        rgbMeta0.color_encoding = jxl::ColorEncoding::LinearSRGB(g0);
        rgbMeta1.color_encoding = jxl::ColorEncoding::LinearSRGB(g1);
        for (const Rect& r : PickCrops(refW, refH, kTile, hf0, hf1)) {
          if (r.w < 8 || r.h < 8) continue;
          auto a0 = Crop(*R, &meta0, r.x, r.y, r.w, r.h);
          auto a1 = Crop(cand.Main(), &meta1, r.x, r.y, r.w, r.h);
          if (!a0 || !a1) continue;
          ImageBundle s0(mm, &rgbMeta0), s1(mm, &rgbMeta1);
          const ImageBundle *l0 = nullptr, *l1 = nullptr;
          if (!jxl::TransformIfNeeded(*a0, jxl::ColorEncoding::LinearSRGB(g0), cms, nullptr, &s0, &l0) ||
              !jxl::TransformIfNeeded(*a1, jxl::ColorEncoding::LinearSRGB(g1), cms, nullptr, &s1, &l1)) continue;
          jxl::JxlButteraugliComparator comp(params, cms);
          ImageF diffmap; float score = -1.f;
          if (!comp.SetReferenceImage(*l0) || !comp.CompareWith(*l1, &diffmap, &score)) continue;
          double p3 = jxl::ComputeDistanceP(diffmap, params, 3.0);
          if (std::isfinite(score) && score > ba) { ba = score; wx = r.x; wy = r.y; }
          if (std::isfinite(p3)) ba3 = std::max(ba3, p3);
        }
      }
    }
    // SSIMULACRA2 (worst of dark/bright blend for alpha images, like the CLI)
    double s2;
    if (!alpha && !cand_alpha && sref) {
      auto r = ComputeSSIMULACRA2CachedInPlace(*sref, cand.Main(), threads);
      if (!r.ok()) { printf("ERR ssimulacra2\n"); fflush(stdout); continue; }
      s2 = std::move(r).value_().Score();
    } else if (!alpha && !cand_alpha) {
      const ImageBundle* R = refMain();
      if (!R) { printf("ERR reference unavailable\n"); fflush(stdout); continue; }
      auto r = ComputeSSIMULACRA2(*R, cand.Main());
      if (!r.ok()) { printf("ERR ssimulacra2\n"); fflush(stdout); continue; }
      s2 = std::move(r).value_().Score();
    } else {
      const ImageBundle* R = refMain();
      if (!R) { printf("ERR reference unavailable\n"); fflush(stdout); continue; }
      auto a = ComputeSSIMULACRA2(*R, cand.Main(), 0.1f);
      auto b = ComputeSSIMULACRA2(*R, cand.Main(), 0.9f);
      if (!a.ok() || !b.ok()) { printf("ERR ssimulacra2\n"); fflush(stdout); continue; }
      s2 = std::min(std::move(a).value_().Score(), std::move(b).value_().Score());
    }
    if (!std::isfinite(s2)) { printf("ERR ssimulacra2\n"); fflush(stdout); continue; }
    double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    printf("OK %.6f %.6f %.6f %.4f %.4f %.1f %zu %zu\n", s2, ba, ba3, p10, lowfrac, ms, wx, wy);
    fflush(stdout);
  }
  return 0;
}
