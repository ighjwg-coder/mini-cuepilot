// CamCue PGM 모니터 — GPU 를 못 쓰는 기기용 예비 경로: 프레임 → RGBX_8888 (CPU 변환)
// (메모리 순서 R, G, B, X = 안드로이드 WINDOW_FORMAT_RGBX_8888)
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

#include "frame_view.h"

namespace camcue {

inline void convertToRgbx(const FrameView& f, uint8_t* dst, int dstStride, int dstW, int dstH) {
  const int w = std::min(f.width, dstW);
  const int h = std::min(f.height, dstH);
  if (!f.data || w <= 0 || h <= 0) return;
  if (f.format == PixelFormat::RGBA) {
    for (int y = 0; y < h; ++y) std::memcpy(dst + static_cast<size_t>(y) * dstStride, f.data + static_cast<size_t>(y) * f.stride, static_cast<size_t>(w) * 4);
    return;
  }
  if (f.format == PixelFormat::BGRA) {
    for (int y = 0; y < h; ++y) {
      const uint8_t* s = f.data + static_cast<size_t>(y) * f.stride;
      uint8_t* d = dst + static_cast<size_t>(y) * dstStride;
      for (int x = 0; x < w; ++x, s += 4, d += 4) {
        d[0] = s[2];
        d[1] = s[1];
        d[2] = s[0];
        d[3] = 255;
      }
    }
    return;
  }
  // UYVY: 고정소수점 BT.601/709/2020 제한 범위 변환. 홀수 픽셀 색차는 좌우 평균 (반올림 오차 없게 2배 값으로 계산)
  float m[9];
  float off[3];
  yuvToRgbMatrix(f.matrix, m, off);
  const int cy = static_cast<int>(std::lround(m[0] * 65536.0));
  const int gcb = static_cast<int>(std::lround(m[4] * 65536.0));
  const int bcb = static_cast<int>(std::lround(m[5] * 65536.0));
  const int rcr = static_cast<int>(std::lround(m[6] * 65536.0));
  const int gcr = static_cast<int>(std::lround(m[7] * 65536.0));
  auto clamp8 = [](int v) -> uint8_t { return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v)); };
  // cb2·cr2 = 색차(−128 기준)의 2배 → 결과는 17비트 내림
  auto put = [&](uint8_t* d, int Y, int cb2, int cr2) {
    const int yy = 2 * cy * (Y - 16) + 65536;
    d[0] = clamp8((yy + rcr * cr2) >> 17);
    d[1] = clamp8((yy + gcb * cb2 + gcr * cr2) >> 17);
    d[2] = clamp8((yy + bcb * cb2) >> 17);
    d[3] = 255;
  };
  const int pairs = f.width / 2;
  for (int y = 0; y < h; ++y) {
    const uint8_t* s = f.data + static_cast<size_t>(y) * f.stride;
    uint8_t* d = dst + static_cast<size_t>(y) * dstStride;
    for (int i = 0; i < pairs && 2 * i < w; ++i) {
      const uint8_t* p = s + 4 * i;
      const uint8_t* n = s + 4 * std::min(i + 1, pairs - 1);
      const int u = p[0] - 128;
      const int v = p[2] - 128;
      put(d + 8 * i, p[1], 2 * u, 2 * v);
      if (2 * i + 1 < w) put(d + 8 * i + 4, p[3], u + n[0] - 128, v + n[2] - 128);
    }
  }
}

}  // namespace camcue
