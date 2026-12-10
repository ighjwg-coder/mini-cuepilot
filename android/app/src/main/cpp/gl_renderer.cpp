// CamCue PGM 모니터 — OpenGL ES 그리기 (설명은 gl_renderer.h)
#include "gl_renderer.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace camcue {

namespace {

// ── OpenGL ES 3.0 ──
const char* kVs3 = R"(#version 300 es
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aUv;
out vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
)";

// 1단계: 입력 → RGB (원본 해상도). UYVY 한 텍셀 = U Y0 V Y1 (두 픽셀).
// 색차(U·V)는 짝수 픽셀 위치에 있으므로 홀수 픽셀은 좌우 색차의 평균 (4:2:2 표준 복원)
const char* kConv3 = R"(#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uTex;
uniform int uMode;      // 0 = UYVY, 1 = RGBA, 2 = BGRA
uniform ivec2 uTexSize; // 입력 텍스처 크기
uniform mat3 uM;
uniform vec3 uOff;
out vec4 oColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (uMode == 0) {
    int tx = p.x >> 1;
    vec4 m = texelFetch(uTex, ivec2(tx, p.y), 0);
    vec3 yuv;
    if ((p.x & 1) == 0) {
      yuv = vec3(m.g, m.r, m.b);
    } else {
      vec4 n = texelFetch(uTex, ivec2(min(tx + 1, uTexSize.x - 1), p.y), 0);
      yuv = vec3(m.a, 0.5 * (m.r + n.r), 0.5 * (m.b + n.b));
    }
    oColor = vec4(clamp(uM * (yuv - uOff), 0.0, 1.0), 1.0);
  } else {
    vec4 c = texelFetch(uTex, p, 0);
    oColor = vec4(uMode == 2 ? c.bgr : c.rgb, 1.0);
  }
}
)";

// 2단계: 화면에 그리기. 확대는 Catmull-Rom (쌍선형 9탭 근사), 그 외엔 하드웨어 필터(쌍선형/삼선형)
const char* kShow3 = R"(#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform int uCubic;
in vec2 vUv;
out vec4 oColor;
vec3 catmullRom(vec2 uv) {
  vec2 pos = uv * uTexSize;
  vec2 t1 = floor(pos - 0.5) + 0.5;
  vec2 f = pos - t1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 t12 = (t1 + w2 / w12) / uTexSize;
  vec2 t0 = (t1 - 1.0) / uTexSize;
  vec2 t3 = (t1 + 2.0) / uTexSize;
  vec3 c = texture(uTex, vec2(t0.x, t0.y)).rgb * (w0.x * w0.y);
  c += texture(uTex, vec2(t12.x, t0.y)).rgb * (w12.x * w0.y);
  c += texture(uTex, vec2(t3.x, t0.y)).rgb * (w3.x * w0.y);
  c += texture(uTex, vec2(t0.x, t12.y)).rgb * (w0.x * w12.y);
  c += texture(uTex, vec2(t12.x, t12.y)).rgb * (w12.x * w12.y);
  c += texture(uTex, vec2(t3.x, t12.y)).rgb * (w3.x * w12.y);
  c += texture(uTex, vec2(t0.x, t3.y)).rgb * (w0.x * w3.y);
  c += texture(uTex, vec2(t12.x, t3.y)).rgb * (w12.x * w3.y);
  c += texture(uTex, vec2(t3.x, t3.y)).rgb * (w3.x * w3.y);
  return c;
}
void main() {
  vec3 c = uCubic == 1 ? catmullRom(vUv) : texture(uTex, vUv).rgb;
  oColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
)";

// ── OpenGL ES 2.0 (아주 오래된 기기용: 쌍선형만) ──
const char* kVs2 = R"(attribute vec2 aPos;
attribute vec2 aUv;
varying vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
)";

const char* kConv2 = R"(#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D uTex;
uniform float uMode;
uniform vec2 uTexSize;
uniform mat3 uM;
uniform vec3 uOff;
void main() {
  vec2 p = floor(gl_FragCoord.xy);
  if (uMode < 0.5) {
    float tx = floor(p.x * 0.5);
    float odd = p.x - tx * 2.0;
    float v = (p.y + 0.5) / uTexSize.y;
    vec4 m = texture2D(uTex, vec2((tx + 0.5) / uTexSize.x, v));
    vec4 n = texture2D(uTex, vec2((min(tx + 1.0, uTexSize.x - 1.0) + 0.5) / uTexSize.x, v));
    vec3 yuv = vec3(mix(m.g, m.a, odd), mix(m.r, 0.5 * (m.r + n.r), odd), mix(m.b, 0.5 * (m.b + n.b), odd));
    gl_FragColor = vec4(clamp(uM * (yuv - uOff), 0.0, 1.0), 1.0);
  } else {
    vec4 c = texture2D(uTex, (p + 0.5) / uTexSize);
    gl_FragColor = vec4(uMode > 1.5 ? c.bgr : c.rgb, 1.0);
  }
}
)";

const char* kShow2 = R"(precision mediump float;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform float uCubic;
varying vec2 vUv;
void main() {
  gl_FragColor = vec4(texture2D(uTex, vUv).rgb, 1.0);
}
)";

// 화면 전체 사각형 (삼각형 띠): x, y, u, v — 화면 위쪽(y=+1)이 영상 첫 줄(v=0)
const float kQuad[] = {
    -1.f, -1.f, 0.f, 1.f,  //
    1.f,  -1.f, 1.f, 1.f,  //
    -1.f, 1.f,  0.f, 0.f,  //
    1.f,  1.f,  1.f, 0.f,  //
};

}  // namespace

unsigned GlRenderer::compile(unsigned type, const char* src) {
  const GLuint s = glCreateShader(type);
  glShaderSource(s, 1, &src, nullptr);
  glCompileShader(s);
  GLint ok = 0;
  glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
  if (!ok) {
    char log[1024] = {0};
    glGetShaderInfoLog(s, sizeof(log) - 1, nullptr, log);
    error_ = std::string("shader: ") + log;
    glDeleteShader(s);
    return 0;
  }
  return s;
}

unsigned GlRenderer::link(const char* vs, const char* fs) {
  const GLuint v = compile(GL_VERTEX_SHADER, vs);
  const GLuint f = v ? compile(GL_FRAGMENT_SHADER, fs) : 0;
  if (!v || !f) {
    if (v) glDeleteShader(v);
    return 0;
  }
  const GLuint p = glCreateProgram();
  glAttachShader(p, v);
  glAttachShader(p, f);
  glBindAttribLocation(p, 0, "aPos");
  glBindAttribLocation(p, 1, "aUv");
  glLinkProgram(p);
  glDeleteShader(v);
  glDeleteShader(f);
  GLint ok = 0;
  glGetProgramiv(p, GL_LINK_STATUS, &ok);
  if (!ok) {
    char log[1024] = {0};
    glGetProgramInfoLog(p, sizeof(log) - 1, nullptr, log);
    error_ = std::string("link: ") + log;
    glDeleteProgram(p);
    return 0;
  }
  return p;
}

bool GlRenderer::init(bool es3) {
  forget();
  es3_ = es3;
  convProg_ = link(es3 ? kVs3 : kVs2, es3 ? kConv3 : kConv2);
  showProg_ = convProg_ ? link(es3 ? kVs3 : kVs2, es3 ? kShow3 : kShow2) : 0;
  if (!convProg_ || !showProg_) {
    release();
    return false;
  }
  cTex_ = glGetUniformLocation(convProg_, "uTex");
  cMode_ = glGetUniformLocation(convProg_, "uMode");
  cTexSize_ = glGetUniformLocation(convProg_, "uTexSize");
  cM_ = glGetUniformLocation(convProg_, "uM");
  cOff_ = glGetUniformLocation(convProg_, "uOff");
  sTex_ = glGetUniformLocation(showProg_, "uTex");
  sTexSize_ = glGetUniformLocation(showProg_, "uTexSize");
  sCubic_ = glGetUniformLocation(showProg_, "uCubic");

  glGenBuffers(1, &vbo_);
  glBindBuffer(GL_ARRAY_BUFFER, vbo_);
  glBufferData(GL_ARRAY_BUFFER, sizeof(kQuad), kQuad, GL_STATIC_DRAW);
  glBindBuffer(GL_ARRAY_BUFFER, 0);

  glGenTextures(1, &srcTex_);
  glBindTexture(GL_TEXTURE_2D, srcTex_);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);

  glGenTextures(1, &rgbTex_);
  glBindTexture(GL_TEXTURE_2D, rgbTex_);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
  minFilter_ = GL_LINEAR;
  glBindTexture(GL_TEXTURE_2D, 0);

  glGenFramebuffers(1, &fbo_);
  ready_ = glGetError() == GL_NO_ERROR;
  if (!ready_) {
    error_ = "GL error during init";
    release();
  }
  return ready_;
}

void GlRenderer::release() {
  if (convProg_) glDeleteProgram(convProg_);
  if (showProg_) glDeleteProgram(showProg_);
  if (vbo_) glDeleteBuffers(1, &vbo_);
  if (srcTex_) glDeleteTextures(1, &srcTex_);
  if (rgbTex_) glDeleteTextures(1, &rgbTex_);
  if (fbo_) glDeleteFramebuffers(1, &fbo_);
  forget();
}

void GlRenderer::forget() {
  ready_ = false;
  hasFrame_ = false;
  mipsValid_ = false;
  convProg_ = showProg_ = vbo_ = srcTex_ = rgbTex_ = fbo_ = 0;
  srcW_ = srcH_ = w_ = h_ = 0;
  aspect_ = 0;
  minFilter_ = 0;
}

void GlRenderer::drawQuad() {
  glBindBuffer(GL_ARRAY_BUFFER, vbo_);
  glEnableVertexAttribArray(0);
  glEnableVertexAttribArray(1);
  glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 4 * sizeof(float), reinterpret_cast<const void*>(0));
  glVertexAttribPointer(1, 2, GL_FLOAT, GL_FALSE, 4 * sizeof(float), reinterpret_cast<const void*>(2 * sizeof(float)));
  glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
  glDisableVertexAttribArray(0);
  glDisableVertexAttribArray(1);
  glBindBuffer(GL_ARRAY_BUFFER, 0);
}

bool GlRenderer::upload(const FrameView& f) {
  if (!ready_ || !f.data || f.width <= 0 || f.height <= 0) return false;
  const bool uyvy = f.format == PixelFormat::UYVY;
  if (uyvy && (f.width & 1)) return false;
  const int tw = uyvy ? f.width / 2 : f.width;
  const int th = f.height;
  const int rowBytes = tw * 4;
  if (f.stride < rowBytes) return false;

  glActiveTexture(GL_TEXTURE0);
  glBindTexture(GL_TEXTURE_2D, srcTex_);
  glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
  if (tw != srcW_ || th != srcH_) {
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, tw, th, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
    srcW_ = tw;
    srcH_ = th;
  }
  if (f.stride == rowBytes) {
    glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, tw, th, GL_RGBA, GL_UNSIGNED_BYTE, f.data);
  } else if (es3_ && f.stride % 4 == 0) {
    glPixelStorei(GL_UNPACK_ROW_LENGTH, f.stride / 4);
    glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, tw, th, GL_RGBA, GL_UNSIGNED_BYTE, f.data);
    glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
  } else {
    repack_.resize(static_cast<size_t>(rowBytes) * static_cast<size_t>(th));
    for (int y = 0; y < th; ++y) {
      std::memcpy(&repack_[static_cast<size_t>(y) * static_cast<size_t>(rowBytes)], f.data + static_cast<size_t>(y) * static_cast<size_t>(f.stride),
                  static_cast<size_t>(rowBytes));
    }
    glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, tw, th, GL_RGBA, GL_UNSIGNED_BYTE, repack_.data());
  }

  if (f.width != w_ || f.height != h_) {
    glBindTexture(GL_TEXTURE_2D, rgbTex_);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, f.width, f.height, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    minFilter_ = GL_LINEAR;
    glBindFramebuffer(GL_FRAMEBUFFER, fbo_);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, rgbTex_, 0);
    const GLenum st = glCheckFramebufferStatus(GL_FRAMEBUFFER);
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    if (st != GL_FRAMEBUFFER_COMPLETE) {
      error_ = "framebuffer incomplete";
      w_ = h_ = 0;
      return false;
    }
    w_ = f.width;
    h_ = f.height;
    glActiveTexture(GL_TEXTURE0);
    glBindTexture(GL_TEXTURE_2D, srcTex_);
  }

  float m[9];
  float off[3];
  yuvToRgbMatrix(f.matrix, m, off);
  glBindFramebuffer(GL_FRAMEBUFFER, fbo_);
  glViewport(0, 0, w_, h_);
  glDisable(GL_BLEND);
  glDisable(GL_DEPTH_TEST);
  glDisable(GL_SCISSOR_TEST);
  glUseProgram(convProg_);
  glUniform1i(cTex_, 0);
  const int mode = uyvy ? 0 : (f.format == PixelFormat::BGRA ? 2 : 1);
  if (es3_) {
    glUniform1i(cMode_, mode);
    glUniform2i(cTexSize_, tw, th);
  } else {
    glUniform1f(cMode_, static_cast<float>(mode));
    glUniform2f(cTexSize_, static_cast<float>(tw), static_cast<float>(th));
  }
  glUniformMatrix3fv(cM_, 1, GL_FALSE, m);
  glUniform3f(cOff_, off[0], off[1], off[2]);
  drawQuad();
  glBindFramebuffer(GL_FRAMEBUFFER, 0);

  aspect_ = f.aspect > 0 ? f.aspect : static_cast<float>(w_) / static_cast<float>(h_);
  hasFrame_ = true;
  mipsValid_ = false;
  return true;
}

void GlRenderer::draw(int surfaceW, int surfaceH) {
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glViewport(0, 0, surfaceW, surfaceH);
  glDisable(GL_SCISSOR_TEST);
  glClearColor(0.f, 0.f, 0.f, 1.f);
  glClear(GL_COLOR_BUFFER_BIT);
  if (!ready_ || !hasFrame_ || surfaceW <= 0 || surfaceH <= 0) return;

  // 비율 유지 (남는 곳은 검정)
  int fw = surfaceW;
  int fh = static_cast<int>(std::lround(static_cast<double>(surfaceW) / aspect_));
  if (fh > surfaceH) {
    fh = surfaceH;
    fw = static_cast<int>(std::lround(static_cast<double>(surfaceH) * aspect_));
  }
  fw = std::max(1, fw);
  fh = std::max(1, fh);
  const int x = (surfaceW - fw) / 2;
  const int y = (surfaceH - fh) / 2;
  const float sx = static_cast<float>(fw) / static_cast<float>(w_);
  const float sy = static_cast<float>(fh) / static_cast<float>(h_);
  const bool down = std::min(sx, sy) < 0.95f;
  const bool cubic = es3_ && !down && std::max(sx, sy) > 1.05f;

  glActiveTexture(GL_TEXTURE0);
  glBindTexture(GL_TEXTURE_2D, rgbTex_);
  int wantMin = GL_LINEAR;
  if (down && es3_) {
    if (!mipsValid_) {
      glGenerateMipmap(GL_TEXTURE_2D);
      mipsValid_ = true;
    }
    wantMin = GL_LINEAR_MIPMAP_LINEAR;
  }
  if (wantMin != minFilter_) {
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, wantMin);
    minFilter_ = wantMin;
  }

  glViewport(x, y, fw, fh);
  glUseProgram(showProg_);
  glUniform1i(sTex_, 0);
  glUniform2f(sTexSize_, static_cast<float>(w_), static_cast<float>(h_));
  if (es3_) {
    glUniform1i(sCubic_, cubic ? 1 : 0);
  } else if (sCubic_ >= 0) {
    glUniform1f(sCubic_, 0.f);
  }
  drawQuad();
}

}  // namespace camcue
