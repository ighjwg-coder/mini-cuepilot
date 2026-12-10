// CamCue PGM 모니터 — OpenGL ES 그리기 (현재 EGL 컨텍스트에서 동작, 안드로이드·PC 시험 공용)
//
//  1단계: 받은 프레임(UYVY 등)을 텍스처로 올리고 GPU 셰이더로 RGB 변환 (원본 해상도 그대로)
//         → 휴대폰 CPU 로 색 변환·복사를 하지 않아 프레임마다 걸리는 시간이 짧고 일정함
//  2단계: 화면 크기에 맞춰 비율 유지해 그림
//         확대(예: 저대역 640×360 → 폰 화면)는 Catmull-Rom 쌍삼차 보간 → 쌍선형보다 선명
//         축소(예: 1080p → 폰 세로 화면)는 밉맵(삼선형) → 잔무늬(계단·반짝임) 억제
#pragma once

#include <GLES3/gl3.h>

#include <cstdint>
#include <string>
#include <vector>

#include "frame_view.h"

namespace camcue {

class GlRenderer {
 public:
  /** 현재 컨텍스트에서 셰이더·텍스처 준비. es3 = OpenGL ES 3.0 이상 컨텍스트 */
  bool init(bool es3);
  /** GL 자원 해제 (컨텍스트가 현재일 때) */
  void release();
  /** 컨텍스트가 이미 사라졌을 때: GL 호출 없이 상태만 비움 */
  void forget();

  /** 프레임을 텍스처에 올리고 RGB 로 변환해 둠 */
  bool upload(const FrameView& f);
  bool hasFrame() const { return hasFrame_; }
  /** 기본 프레임버퍼(화면)에 그림. 크기 = 화면 버퍼 크기 */
  void draw(int surfaceW, int surfaceH);

  bool ready() const { return ready_; }
  const std::string& error() const { return error_; }

 private:
  unsigned compile(unsigned type, const char* src);
  unsigned link(const char* vs, const char* fs);
  void drawQuad();

  bool es3_ = false;
  bool ready_ = false;
  bool hasFrame_ = false;
  bool mipsValid_ = false;
  unsigned convProg_ = 0;
  unsigned showProg_ = 0;
  unsigned vbo_ = 0;
  unsigned srcTex_ = 0;
  unsigned rgbTex_ = 0;
  unsigned fbo_ = 0;
  int srcW_ = 0;  // 입력 텍스처 크기 (UYVY 는 가로가 영상의 절반)
  int srcH_ = 0;
  int w_ = 0;  // 영상 크기
  int h_ = 0;
  float aspect_ = 0;
  int minFilter_ = 0;
  int cTex_ = -1, cMode_ = -1, cTexSize_ = -1, cM_ = -1, cOff_ = -1;
  int sTex_ = -1, sTexSize_ = -1, sCubic_ = -1;
  std::vector<uint8_t> repack_;
  std::string error_;
};

}  // namespace camcue
