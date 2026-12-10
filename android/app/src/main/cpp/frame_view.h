// CamCue PGM 모니터 — 화면에 그릴 프레임 한 장의 정보 (NDI 헤더와 무관한 공용 형식)
#pragma once

#include <cctype>
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace camcue {

enum class PixelFormat {
  UYVY,  // 4:2:2 YUV (U Y0 V Y1), NDI 기본. UYVA 는 뒤의 알파 평면을 무시하고 UYVY 로 취급
  RGBA,  // RGBA / RGBX
  BGRA,  // BGRA / BGRX
};

/**
 * YUV → RGB 변환 표준 (신호 범위는 NDI 규격대로 16~235 제한 범위)
 *
 * 기본 BT.709. NDI SDK 문서 표에는 "SD = BT.601, HD = BT.709, UHD = BT.2020" 으로 적혀 있지만,
 * SDK 6.4.0.2 실측 결과 SDK 자신의 RGB→YUV 인코딩과 YUV→RGB 디코딩 모두 해상도와 무관하게 BT.709 를 씀
 * (720×480·1280×720·1920×1080·3840×2160 원본, 저대역 프록시 640×360·640×426·640×512 모두 확인).
 * 문서 표대로 프록시(640×360)를 BT.601 로 풀면 색이 최대 22단계 틀어짐 → 공식 NDI 도구와 같은 BT.709 를 기본으로 함.
 * 프레임 메타데이터에 <ndi_color_info matrix="..."/> 가 있으면 그것을 따름 (NDI 6 규격).
 */
enum class YuvMatrix : uint8_t { BT709, BT601, BT2020 };

struct FrameView {
  PixelFormat format = PixelFormat::UYVY;
  int width = 0;   // 픽셀
  int height = 0;  // 픽셀
  int stride = 0;  // 한 줄 바이트 수
  const uint8_t* data = nullptr;
  float aspect = 0;  // 화면 비율(가로/세로). 0 이하 = width/height (정사각 픽셀)
  YuvMatrix matrix = YuvMatrix::BT709;
};

struct YuvCoeffs {
  double kr;
  double kb;
};

inline YuvCoeffs coeffsFor(YuvMatrix matrix) {
  switch (matrix) {
    case YuvMatrix::BT601:
      return {0.299, 0.114};
    case YuvMatrix::BT2020:
      return {0.2627, 0.0593};
    default:
      return {0.2126, 0.0722};  // BT.709
  }
}

/**
 * NDI 프레임 메타데이터(XML)에서 <ndi_color_info ... matrix="bt_601|bt_709|bt_2020|bt_2100" .../> 를 읽음.
 * 없거나 모르는 값이면 fallback 그대로. (ndi_metadata_group 안에 들어 있어도 찾음)
 */
inline YuvMatrix matrixFromMetadata(const char* xml, YuvMatrix fallback) {
  if (!xml) return fallback;
  const char* tag = std::strstr(xml, "<ndi_color_info");
  if (!tag) return fallback;
  const char* end = std::strchr(tag, '>');
  if (!end) return fallback;
  for (const char* p = tag + 15; p < end; ++p) {
    // 속성 이름 "matrix" (앞은 공백, 뒤는 공백* '=' 공백* 따옴표)
    if (std::strncmp(p, "matrix", 6) != 0 || !std::isspace(static_cast<unsigned char>(p[-1]))) continue;
    const char* q = p + 6;
    while (q < end && std::isspace(static_cast<unsigned char>(*q))) ++q;
    if (q >= end || *q != '=') continue;
    ++q;
    while (q < end && std::isspace(static_cast<unsigned char>(*q))) ++q;
    if (q >= end || (*q != '"' && *q != '\'')) continue;
    const char quote = *q++;
    const char* v = q;
    while (q < end && *q != quote) ++q;
    const std::size_t n = static_cast<std::size_t>(q - v);
    auto is = [&](const char* s) { return std::strlen(s) == n && std::strncmp(v, s, n) == 0; };
    if (is("bt_601")) return YuvMatrix::BT601;
    if (is("bt_709")) return YuvMatrix::BT709;
    if (is("bt_2020") || is("bt_2100")) return YuvMatrix::BT2020;
    return fallback;
  }
  return fallback;
}

/**
 * 제한 범위 YUV(0~1 로 정규화) → RGB(0~1) 행렬.  rgb = M · (yuv − off)
 * m 은 열 우선(column-major) 3×3 — OpenGL 의 mat3 와 같은 순서.
 */
inline void yuvToRgbMatrix(YuvMatrix matrix, float m[9], float off[3]) {
  const YuvCoeffs c = coeffsFor(matrix);
  const double kg = 1.0 - c.kr - c.kb;
  const double sy = 255.0 / 219.0;  // Y: 16~235
  const double sc = 255.0 / 224.0;  // Cb/Cr: 16~240
  const double rCr = 2.0 * (1.0 - c.kr);
  const double bCb = 2.0 * (1.0 - c.kb);
  const double gCb = 2.0 * c.kb * (1.0 - c.kb) / kg;
  const double gCr = 2.0 * c.kr * (1.0 - c.kr) / kg;
  // 열 0 = Y, 열 1 = Cb, 열 2 = Cr  (각 열 = R, G, B)
  m[0] = static_cast<float>(sy);
  m[1] = static_cast<float>(sy);
  m[2] = static_cast<float>(sy);
  m[3] = 0.0f;
  m[4] = static_cast<float>(-gCb * sc);
  m[5] = static_cast<float>(bCb * sc);
  m[6] = static_cast<float>(rCr * sc);
  m[7] = static_cast<float>(-gCr * sc);
  m[8] = 0.0f;
  off[0] = 16.0f / 255.0f;
  off[1] = 128.0f / 255.0f;
  off[2] = 128.0f / 255.0f;
}

}  // namespace camcue
