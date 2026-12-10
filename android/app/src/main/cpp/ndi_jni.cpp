// CamCue PGM 모니터: NDI® 수신 → 고른 리듬으로 화면(Surface)에 그리기
// NDI® is a registered trademark of Vizrt NDI AB. (https://ndi.video)
//
// 구조 (수신기 하나에 스레드 둘)
//   수신 스레드 : NDI 에서 프레임을 받아 대기열에 넣음 (UYVY 그대로 — SDK 쪽 RGB 변환 없음)
//   그리기 스레드: 화면 주사(vsync)마다 깨어나(Choreographer) 페이서가 고른 프레임을 GPU 로 그림
//                → 프레임이 들쭉날쭉 도착해도 화면에는 일정한 간격으로 나감 (frame_pacer.h)
//                GPU(OpenGL ES)를 못 쓰는 기기는 CPU 변환으로 대신 그림 (yuv_cpu.h)
//   "지연 최소" 모드: vsync 를 기다리지 않고 도착 즉시 그림 (가장 빠르지만 리듬은 들쭉날쭉)
//
// Kotlin 쪽(NdiNative.kt)에서 부르는 함수: 소스 찾기 · 수신 시작 · 화면 연결 · 상태 · 종료
#include <jni.h>
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <android/choreographer.h>
#include <android/log.h>
#include <android/looper.h>
#include <android/native_window.h>
#include <android/native_window_jni.h>
#include <dlfcn.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <Processing.NDI.Lib.h>

#include "frame_pacer.h"
#include "frame_view.h"
#include "gl_renderer.h"
#include "media_clock.h"
#include "yuv_cpu.h"

#define LOG_TAG "CamCueNDI"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)

namespace {

// Kotlin(PgmMonitor) 과 같은 값
constexpr int kPacingSmooth = 0;  // 부드럽게 (기본): 지터만큼만 자동으로 기다림
constexpr int kPacingSmoother = 1;  // 더 부드럽게: 최근 최대 지터까지 흡수 (불안정한 Wi-Fi)
constexpr int kPacingDirect = 2;  // 지연 최소: 도착 즉시

constexpr size_t kMaxQueue = 8;  // 대기열 최대 (넘치면 오래된 것부터 버림)

int64_t nowNs() {
  timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return static_cast<int64_t>(ts.tv_sec) * 1000000000LL + ts.tv_nsec;
}

// 영상 스레드 우선순위를 화면 그리기 수준으로 (실패해도 무시)
void raisePriority() { setpriority(PRIO_PROCESS, static_cast<id_t>(gettid()), -4); }

// ── API 레벨이 높은 함수는 있을 때만 (minSdk 24) ──
using PostFrameCallback64 = void (*)(AChoreographer*, AChoreographer_frameCallback64, void*);
using SetFrameRate = int32_t (*)(ANativeWindow*, float, int8_t);

struct LateApi {
  PostFrameCallback64 postFrameCallback64 = nullptr;  // API 29+
  SetFrameRate setFrameRate = nullptr;                // API 30+
};

const LateApi& lateApi() {
  static const LateApi api = [] {
    LateApi a;
    if (void* lib = dlopen("libandroid.so", RTLD_NOW)) {
      a.postFrameCallback64 = reinterpret_cast<PostFrameCallback64>(dlsym(lib, "AChoreographer_postFrameCallback64"));
      a.setFrameRate = reinterpret_cast<SetFrameRate>(dlsym(lib, "ANativeWindow_setFrameRate"));
    }
    return a;
  }();
  return api;
}

struct Queued {
  NDIlib_video_frame_v2_t frame;
  int64_t media;
  int64_t arrival;
};

struct Receiver {
  NDIlib_recv_instance_t recv = nullptr;
  int pacing = kPacingSmooth;
  std::atomic<bool> running{true};
  std::thread capture;
  std::thread render;

  // 받은 프레임 대기열 (수신 → 그리기)
  std::mutex qLock;
  std::deque<Queued> queue;
  camcue::FramePacer pacer;
  camcue::MediaClock clock;

  // 화면(Surface) 바꾸기 요청 (UI → 그리기)
  std::mutex sLock;
  std::condition_variable sCv;
  ANativeWindow* pendingWindow = nullptr;
  bool pending = false;
  uint64_t requestNo = 0;
  uint64_t doneNo = 0;
  bool renderAlive = true;
  ALooper* looper = nullptr;

  // 상태
  std::atomic<int64_t> shown{0};
  std::atomic<int64_t> skipped{0};
  std::atomic<int64_t> late{0};
  std::atomic<int64_t> extraUs{0};
  std::atomic<int> width{0};
  std::atomic<int> height{0};
  std::atomic<int> fpsMilli{0};
  std::atomic<int> refreshMilliHz{0};
  std::atomic<int> renderMode{0};  // 0 아직, 1 GPU(ES3), 2 GPU(ES2), 3 CPU
  std::atomic<int> mediaSource{2};
  std::atomic<bool> unsupportedLogged{false};
};

bool toView(const NDIlib_video_frame_v2_t& v, camcue::FrameView* out) {
  switch (v.FourCC) {
    case NDIlib_FourCC_video_type_UYVY:
    case NDIlib_FourCC_video_type_UYVA:
      out->format = camcue::PixelFormat::UYVY;
      break;
    case NDIlib_FourCC_video_type_RGBA:
    case NDIlib_FourCC_video_type_RGBX:
      out->format = camcue::PixelFormat::RGBA;
      break;
    case NDIlib_FourCC_video_type_BGRA:
    case NDIlib_FourCC_video_type_BGRX:
      out->format = camcue::PixelFormat::BGRA;
      break;
    default:
      return false;
  }
  if (v.xres <= 0 || v.yres <= 0 || !v.p_data) return false;
  const int bpp = out->format == camcue::PixelFormat::UYVY ? 2 : 4;
  out->width = v.xres;
  out->height = v.yres;
  out->stride = v.line_stride_in_bytes > 0 ? v.line_stride_in_bytes : v.xres * bpp;
  out->data = v.p_data;
  out->aspect = v.picture_aspect_ratio > 0 ? v.picture_aspect_ratio : 0.f;
  // 색 기준: 메타데이터(ndi_color_info)가 있으면 그것, 없으면 BT.709 (frame_view.h 설명 참고)
  out->matrix = camcue::matrixFromMetadata(v.p_metadata, camcue::YuvMatrix::BT709);
  return true;
}

int64_t frameNs(const NDIlib_video_frame_v2_t& v) {
  if (v.frame_rate_N <= 0 || v.frame_rate_D <= 0) return 0;
  return static_cast<int64_t>(1e9 * static_cast<double>(v.frame_rate_D) / static_cast<double>(v.frame_rate_N));
}

void wakeRender(Receiver* r) {
  std::lock_guard<std::mutex> g(r->sLock);
  if (r->looper) ALooper_wake(r->looper);
}

// ── 수신 스레드 ──
void captureLoop(Receiver* r) {
  raisePriority();
  std::vector<NDIlib_video_frame_v2_t> toFree;
  while (r->running) {
    NDIlib_video_frame_v2_t v;
    // 오디오·메타데이터는 받지 않음 (NULL) — 화면 확인용
    const NDIlib_frame_type_e type = NDIlib_recv_capture_v3(r->recv, &v, nullptr, nullptr, 100);
    if (type == NDIlib_frame_type_video) {
      const int64_t arrival = nowNs();
      camcue::FrameView fv;
      if (!toView(v, &fv)) {
        if (!r->unsupportedLogged.exchange(true)) LOGW("unsupported video FourCC 0x%08x", static_cast<unsigned>(v.FourCC));
        NDIlib_recv_free_video_v2(r->recv, &v);
        continue;
      }
      r->width = v.xres;
      r->height = v.yres;
      r->fpsMilli = v.frame_rate_D > 0 ? static_cast<int>(1000.0 * v.frame_rate_N / v.frame_rate_D) : 0;
      {
        std::lock_guard<std::mutex> g(r->qLock);
        bool rebased = false;
        const int64_t media = r->clock.next(v.timecode, v.timestamp, arrival, frameNs(v), &rebased);
        r->mediaSource = static_cast<int>(r->clock.source());
        if (rebased) r->pacer.reset();
        if (r->pacer.onArrival(media, arrival) || rebased) {
          // 시간 기준이 바뀜 → 이전 프레임들은 비교할 수 없으니 버림
          for (auto& q : r->queue) toFree.push_back(q.frame);
          r->queue.clear();
        }
        r->queue.push_back(Queued{v, media, arrival});
        while (r->queue.size() > kMaxQueue) {
          toFree.push_back(r->queue.front().frame);
          r->queue.pop_front();
          r->skipped++;
        }
      }
      for (auto& f : toFree) NDIlib_recv_free_video_v2(r->recv, &f);
      toFree.clear();
      if (r->pacing == kPacingDirect) wakeRender(r);
    } else if (type == NDIlib_frame_type_error) {
      // 연결이 끊긴 직후 등: 곧바로 다시 부르면 CPU 를 계속 씀 → 잠깐 쉬고 다시 (SDK 가 알아서 재연결)
      std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
  }
}

// ── 그리기 스레드 ──
class Renderer {
 public:
  explicit Renderer(Receiver* r) : r_(r) {}

  void run() {
    raisePriority();
    ALooper* looper = ALooper_prepare(0);
    ALooper_acquire(looper);
    {
      std::lock_guard<std::mutex> g(r_->sLock);
      r_->looper = looper;
    }
    choreographer_ = AChoreographer_getInstance();
    if (choreographer_) postVsync();
    applySurfaceRequest();
    while (r_->running) {
      ALooper_pollOnce(choreographer_ ? 100 : 8, nullptr, nullptr, nullptr);
      applySurfaceRequest();
      if (!r_->running) break;
      if (!choreographer_) onVsync(nowNs());  // (Choreographer 를 못 쓰는 경우) 8ms 마다
      if (r_->pacing == kPacingDirect) presentNewest();
    }
    {
      std::lock_guard<std::mutex> g(r_->sLock);
      r_->looper = nullptr;
      r_->renderAlive = false;
      if (r_->pendingWindow) ANativeWindow_release(r_->pendingWindow);
      r_->pendingWindow = nullptr;
      r_->pending = false;
      r_->doneNo = r_->requestNo;
    }
    r_->sCv.notify_all();
    destroyEgl();
    if (window_) ANativeWindow_release(window_);
    window_ = nullptr;
    ALooper_release(looper);
  }

 private:
  // ── vsync ──
  static void vsync64(int64_t frameTimeNanos, void* self) { static_cast<Renderer*>(self)->onVsync(frameTimeNanos); }
  static void vsync32(long frameTimeNanos, void* self) {
    // 32비트 기기의 옛 API 는 시각이 잘릴 수 있음 → 64비트 long 일 때만 그 값, 아니면 지금 시각
    static_cast<Renderer*>(self)->onVsync(sizeof(long) >= 8 ? static_cast<int64_t>(frameTimeNanos) : nowNs());
  }

  void postVsync() {
    if (lateApi().postFrameCallback64) {
      lateApi().postFrameCallback64(choreographer_, vsync64, this);
    } else {
      AChoreographer_postFrameCallback(choreographer_, vsync32, this);
    }
  }

  void onVsync(int64_t t) {
    if (!r_->running) return;
    if (choreographer_) postVsync();
    trackRefresh(t);

    Queued item{};
    bool have = false;
    {
      std::lock_guard<std::mutex> g(r_->qLock);
      if (!r_->queue.empty()) {
        int idx;
        if (r_->pacing == kPacingDirect) {
          idx = static_cast<int>(r_->queue.size()) - 1;
        } else {
          idx = r_->pacer.pick(r_->queue, [](const Queued& q) { return q.media; }, t);
        }
        if (idx >= 0) {
          for (int i = 0; i < idx; ++i) drop_.push_back(r_->queue[static_cast<size_t>(i)].frame);
          item = r_->queue[static_cast<size_t>(idx)];
          have = true;
          r_->queue.erase(r_->queue.begin(), r_->queue.begin() + idx + 1);
          r_->skipped += idx;
        }
      }
      r_->late = r_->pacer.lateCount();
      r_->extraUs = r_->pacer.extraNs() / 1000;
    }
    freeDropped();
    if (have) {
      present(item.frame);
      NDIlib_recv_free_video_v2(r_->recv, &item.frame);
    } else {
      redrawIfResized();
    }
  }

  // 지연 최소 모드: 새 프레임이 오면 바로 (밀린 것 중 가장 최신만)
  void presentNewest() {
    Queued item{};
    {
      std::lock_guard<std::mutex> g(r_->qLock);
      if (r_->queue.empty()) return;
      for (size_t i = 0; i + 1 < r_->queue.size(); ++i) drop_.push_back(r_->queue[i].frame);
      r_->skipped += static_cast<int64_t>(r_->queue.size() - 1);
      item = r_->queue.back();
      r_->queue.clear();
    }
    freeDropped();
    present(item.frame);
    NDIlib_recv_free_video_v2(r_->recv, &item.frame);
  }

  void freeDropped() {
    for (auto& f : drop_) NDIlib_recv_free_video_v2(r_->recv, &f);
    drop_.clear();
  }

  // 화면 주사 주기 측정 (상태 표시용 + 프레임레이트 힌트)
  void trackRefresh(int64_t t) {
    if (lastVsync_ > 0) {
      const int64_t d = t - lastVsync_;
      if (d > 2000000 && d < 50000000) {
        periods_[periodNo_++ % periods_.size()] = d;
      }
    }
    lastVsync_ = t;
    if (periodNo_ >= periods_.size() && periodNo_ % 30 == 0) {
      std::array<int64_t, 32> s = periods_;
      std::nth_element(s.begin(), s.begin() + 16, s.end());
      if (s[16] > 0) r_->refreshMilliHz = static_cast<int>(1e12 / static_cast<double>(s[16]));
      hintFrameRate();
    }
  }

  // 화면 주사율이 영상 fps 의 정수배가 아니면(예: 90Hz 화면 + 60fps) 시스템에 영상 fps 를 알려
  // 맞는 주사율(60/120Hz)로 바꿀 수 있게 함 (안드로이드 11+, 바꿀지는 시스템이 정함)
  void hintFrameRate() {
    const float fps = static_cast<float>(r_->fpsMilli.load()) / 1000.f;
    const float hz = static_cast<float>(r_->refreshMilliHz.load()) / 1000.f;
    if (!window_ || !lateApi().setFrameRate || fps < 1.f || hz < 1.f) return;
    const float ratio = hz / fps;
    if (std::fabs(ratio - std::round(ratio)) < 0.1f) return;
    if (std::fabs(hintedFps_ - fps) < 0.01f) return;
    hintedFps_ = fps;
    lateApi().setFrameRate(window_, fps, 1 /* ANATIVEWINDOW_FRAME_RATE_COMPATIBILITY_FIXED_SOURCE */);
    LOGI("frame rate hint %.3f (display %.1fHz)", static_cast<double>(fps), static_cast<double>(hz));
  }

  // ── 화면(Surface) 바꾸기 ──
  void applySurfaceRequest() {
    ANativeWindow* next = nullptr;
    uint64_t no = 0;
    {
      std::lock_guard<std::mutex> g(r_->sLock);
      if (!r_->pending) return;
      next = r_->pendingWindow;
      r_->pendingWindow = nullptr;
      r_->pending = false;
      no = r_->requestNo;
    }
    setWindow(next);
    {
      std::lock_guard<std::mutex> g(r_->sLock);
      r_->doneNo = std::max(r_->doneNo, no);
    }
    r_->sCv.notify_all();
  }

  void setWindow(ANativeWindow* w) {
    if (w && w == window_) {
      ANativeWindow_release(w);  // 같은 창: 받은 참조만 돌려줌
      return;
    }
    destroySurface();
    if (window_) ANativeWindow_release(window_);
    window_ = w;
    cpuW_ = cpuH_ = 0;
    hintedFps_ = 0;
    surfaceFailures_ = 0;
    drawnW_ = drawnH_ = 0;
    // 새 화면에 마지막 프레임을 바로 (다음 프레임까지 빈 화면이 보이지 않게)
    if (window_ && !cpuMode_ && gl_.hasFrame() && ensureSurface()) drawAndSwap();
  }

  // ── EGL / OpenGL ES ──
  bool ensureEgl() {
    if (ctx_ != EGL_NO_CONTEXT) return true;
    if (eglFailed_) return false;
    dpy_ = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    if (dpy_ == EGL_NO_DISPLAY || !eglInitialize(dpy_, nullptr, nullptr)) {
      failGpu("eglInitialize");
      return false;
    }
    for (int ver : {3, 2}) {
      const EGLint attrs[] = {EGL_RENDERABLE_TYPE, ver == 3 ? EGL_OPENGL_ES3_BIT_KHR : EGL_OPENGL_ES2_BIT,
                              EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
                              EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8,
                              EGL_NONE};
      EGLConfig cfg = nullptr;
      EGLint n = 0;
      if (!eglChooseConfig(dpy_, attrs, &cfg, 1, &n) || n < 1) continue;
      const EGLint ctxAttrs[] = {EGL_CONTEXT_CLIENT_VERSION, ver, EGL_NONE};
      ctx_ = eglCreateContext(dpy_, cfg, EGL_NO_CONTEXT, ctxAttrs);
      if (ctx_ != EGL_NO_CONTEXT) {
        cfg_ = cfg;
        es3_ = ver == 3;
        glReady_ = false;
        return true;
      }
    }
    failGpu("eglCreateContext");
    return false;
  }

  bool ensureSurface() {
    if (!window_ || cpuMode_) return false;
    if (!ensureEgl()) return false;
    if (surf_ == EGL_NO_SURFACE) {
      EGLint format = 0;
      if (eglGetConfigAttrib(dpy_, cfg_, EGL_NATIVE_VISUAL_ID, &format)) ANativeWindow_setBuffersGeometry(window_, 0, 0, format);
      surf_ = eglCreateWindowSurface(dpy_, cfg_, window_, nullptr);
      if (surf_ == EGL_NO_SURFACE) {
        // 직전 수신기가 아직 화면을 놓지 않은 경우 등 → 다음 vsync 에 다시. 오래 안 되면 CPU 로
        if (++surfaceFailures_ >= 60) failGpu("eglCreateWindowSurface");
        return false;
      }
      surfaceFailures_ = 0;
      if (!eglMakeCurrent(dpy_, surf_, surf_, ctx_)) {
        destroySurface();
        return false;
      }
      eglSwapInterval(dpy_, r_->pacing == kPacingDirect ? 0 : 1);
    }
    if (!glReady_) {
      glReady_ = gl_.init(es3_);
      if (!glReady_) {
        LOGW("GL init failed: %s", gl_.error().c_str());
        failGpu("GL init");
        return false;
      }
      r_->renderMode = es3_ ? 1 : 2;
      LOGI("GPU renderer (OpenGL ES %d)", es3_ ? 3 : 2);
    }
    return true;
  }

  void destroySurface() {
    if (surf_ != EGL_NO_SURFACE) {
      eglMakeCurrent(dpy_, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
      eglDestroySurface(dpy_, surf_);
      surf_ = EGL_NO_SURFACE;
    }
  }

  void destroyEgl() {
    destroySurface();
    if (ctx_ != EGL_NO_CONTEXT) {
      eglDestroyContext(dpy_, ctx_);  // GL 자원도 함께 사라짐
      ctx_ = EGL_NO_CONTEXT;
    }
    gl_.forget();
    glReady_ = false;
  }

  // GPU 를 쓸 수 없음 → 이 수신기는 CPU 로 그림 (창을 CPU 가 쓰려면 EGL 연결부터 끊어야 함)
  void failGpu(const char* what) {
    LOGW("GPU path unavailable (%s, egl 0x%x) → CPU", what, eglGetError());
    destroyEgl();
    eglFailed_ = true;
    cpuMode_ = true;
    r_->renderMode = 3;
  }

  void drawAndSwap() {
    const int w = ANativeWindow_getWidth(window_);
    const int h = ANativeWindow_getHeight(window_);
    gl_.draw(w, h);
    if (!eglSwapBuffers(dpy_, surf_)) {
      const EGLint e = eglGetError();
      LOGW("eglSwapBuffers 0x%x", e);
      if (e == EGL_CONTEXT_LOST) {
        destroyEgl();  // 다음 프레임에 다시 만듦 (텍스처도 새로)
      } else {
        destroySurface();
      }
      return;
    }
    drawnW_ = w;
    drawnH_ = h;
  }

  void redrawIfResized() {
    if (!window_ || cpuMode_ || surf_ == EGL_NO_SURFACE || !gl_.hasFrame()) return;
    if (ANativeWindow_getWidth(window_) == drawnW_ && ANativeWindow_getHeight(window_) == drawnH_) return;
    drawAndSwap();
  }

  void present(const NDIlib_video_frame_v2_t& v) {
    camcue::FrameView fv;
    if (!window_ || !toView(v, &fv)) return;
    if (!cpuMode_ && ensureSurface()) {
      if (gl_.upload(fv)) {
        drawAndSwap();
        r_->shown++;
      } else if (!uploadWarned_) {
        uploadWarned_ = true;
        LOGW("texture upload failed: %s", gl_.error().c_str());
      }
      return;
    }
    if (cpuMode_) presentCpu(fv);
  }

  void presentCpu(const camcue::FrameView& fv) {
    if (cpuW_ != fv.width || cpuH_ != fv.height) {
      // 버퍼 = 영상 크기. 화면 크기로 늘이는 일은 합성기(SurfaceFlinger)가 (SurfaceView 가 영상 비율로 맞춰져 있음)
      if (ANativeWindow_setBuffersGeometry(window_, fv.width, fv.height, WINDOW_FORMAT_RGBX_8888) != 0) return;
      cpuW_ = fv.width;
      cpuH_ = fv.height;
    }
    ANativeWindow_Buffer buf;
    if (ANativeWindow_lock(window_, &buf, nullptr) != 0) return;
    camcue::convertToRgbx(fv, static_cast<uint8_t*>(buf.bits), buf.stride * 4, buf.width, buf.height);
    ANativeWindow_unlockAndPost(window_);
    r_->shown++;
  }

  Receiver* r_;
  AChoreographer* choreographer_ = nullptr;
  ANativeWindow* window_ = nullptr;
  EGLDisplay dpy_ = EGL_NO_DISPLAY;
  EGLConfig cfg_ = nullptr;
  EGLContext ctx_ = EGL_NO_CONTEXT;
  EGLSurface surf_ = EGL_NO_SURFACE;
  bool es3_ = false;
  bool glReady_ = false;
  bool eglFailed_ = false;
  bool cpuMode_ = false;
  bool uploadWarned_ = false;
  int surfaceFailures_ = 0;
  int cpuW_ = 0;
  int cpuH_ = 0;
  int drawnW_ = 0;
  int drawnH_ = 0;
  float hintedFps_ = 0;
  int64_t lastVsync_ = 0;
  std::array<int64_t, 32> periods_{};
  size_t periodNo_ = 0;
  camcue::GlRenderer gl_;
  std::vector<NDIlib_video_frame_v2_t> drop_;
};

void renderLoop(Receiver* r) {
  Renderer renderer(r);
  renderer.run();
}

// 문자열은 표준 UTF-8 바이트 배열로 주고받는다.
// (JNI 의 GetStringUTFChars/NewStringUTF 는 "Modified UTF-8" 이라 이모지 등이 든 NDI 이름이 깨지거나 앱이 멈출 수 있음)
std::string bytes(JNIEnv* env, jbyteArray a) {
  if (!a) return {};
  const jsize n = env->GetArrayLength(a);
  std::string out(static_cast<size_t>(n), '\0');
  if (n > 0) env->GetByteArrayRegion(a, 0, n, reinterpret_cast<jbyte*>(&out[0]));
  return out;
}

jbyteArray toBytes(JNIEnv* env, const std::string& s) {
  jbyteArray a = env->NewByteArray(static_cast<jsize>(s.size()));
  if (a && !s.empty()) env->SetByteArrayRegion(a, 0, static_cast<jsize>(s.size()), reinterpret_cast<const jbyte*>(s.data()));
  return a;
}

camcue::FramePacer::Config pacerConfig(int pacing) {
  return pacing == kPacingSmoother ? camcue::FramePacer::smooth() : camcue::FramePacer::balanced();
}

}  // namespace

extern "C" {

JNIEXPORT jboolean JNICALL Java_com_camcue_app_NdiNative_init(JNIEnv*, jclass) {
  return NDIlib_initialize() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jstring JNICALL Java_com_camcue_app_NdiNative_version(JNIEnv* env, jclass) {
  const char* v = NDIlib_version();
  return env->NewStringUTF(v ? v : "");
}

// ── 소스 찾기 ──
JNIEXPORT jlong JNICALL Java_com_camcue_app_NdiNative_findCreate(JNIEnv* env, jclass, jbyteArray extraIps) {
  const std::string ips = bytes(env, extraIps);
  NDIlib_find_create_t create;
  create.show_local_sources = true;
  create.p_groups = nullptr;
  create.p_extra_ips = ips.empty() ? nullptr : ips.c_str();
  return reinterpret_cast<jlong>(NDIlib_find_create_v2(&create));
}

/**
 * 소스 목록: "이름\n주소" (UTF-8 바이트) 배열.
 * NDIlib_find_wait_for_sources 는 목록이 "처음 바뀔 때" 바로 돌아오므로, 소스가 여럿이면
 * 일부만 잡힐 수 있다 → 정해진 시간 동안 계속 기다려 모은다.
 */
JNIEXPORT jobjectArray JNICALL Java_com_camcue_app_NdiNative_findSources(JNIEnv* env, jclass, jlong handle, jint timeoutMs) {
  auto find = reinterpret_cast<NDIlib_find_instance_t>(handle);
  jclass byteArrayClass = env->FindClass("[B");
  if (!find) return env->NewObjectArray(0, byteArrayClass, nullptr);
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(std::max(0, static_cast<int>(timeoutMs)));
  for (;;) {
    const auto left = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now()).count();
    if (left <= 0) break;
    NDIlib_find_wait_for_sources(find, static_cast<uint32_t>(left));
  }
  uint32_t count = 0;
  const NDIlib_source_t* sources = NDIlib_find_get_current_sources(find, &count);
  jobjectArray out = env->NewObjectArray(static_cast<jsize>(count), byteArrayClass, nullptr);
  for (uint32_t i = 0; i < count; ++i) {
    std::string item = sources[i].p_ndi_name ? sources[i].p_ndi_name : "";
    item += "\n";
    if (sources[i].p_url_address) item += sources[i].p_url_address;
    jbyteArray b = toBytes(env, item);
    env->SetObjectArrayElement(out, static_cast<jsize>(i), b);
    env->DeleteLocalRef(b);
  }
  return out;
}

JNIEXPORT void JNICALL Java_com_camcue_app_NdiNative_findDestroy(JNIEnv*, jclass, jlong handle) {
  if (handle) NDIlib_find_destroy(reinterpret_cast<NDIlib_find_instance_t>(handle));
}

// ── 수신 ──
// lowBandwidth: NDI 저대역 프록시(약 640×360). videoOnly: 오디오는 받지 않음(NDI 6.4+ 요청, Wi-Fi 부담 ↓)
JNIEXPORT jlong JNICALL Java_com_camcue_app_NdiNative_recvCreate(JNIEnv* env, jclass, jbyteArray name, jbyteArray url, jboolean lowBandwidth,
                                                                 jboolean videoOnly, jint pacing) {
  const std::string n = bytes(env, name);
  const std::string u = bytes(env, url);
  NDIlib_source_t source;
  source.p_ndi_name = n.c_str();
  source.p_url_address = u.empty() ? nullptr : u.c_str();

  NDIlib_recv_create_v3_t create;
  create.source_to_connect_to = source;
  // 알파 없는 영상은 UYVY 그대로(SDK 변환 없음 → 가장 빠름), 알파가 있으면 RGBA
  create.color_format = NDIlib_recv_color_format_UYVY_RGBA;
  if (lowBandwidth) {
    create.bandwidth = videoOnly ? NDIlib_recv_bandwidth_video_only_lowest : NDIlib_recv_bandwidth_lowest;
  } else {
    create.bandwidth = videoOnly ? NDIlib_recv_bandwidth_video_only_highest : NDIlib_recv_bandwidth_highest;
  }
  create.allow_video_fields = false;
  create.p_ndi_recv_name = "CamCue PGM Monitor";

  NDIlib_recv_instance_t recv = NDIlib_recv_create_v3(&create);
  if (!recv) {
    LOGW("NDIlib_recv_create_v3 failed");
    return 0;
  }
  auto* r = new Receiver();
  r->recv = recv;
  r->pacing = pacing;
  r->pacer.setConfig(pacerConfig(pacing));
  r->capture = std::thread(captureLoop, r);
  r->render = std::thread(renderLoop, r);
  return reinterpret_cast<jlong>(r);
}

/**
 * 화면 연결/해제. 그리기 스레드가 실제로 바꿀 때까지 기다린다
 * (SurfaceHolder.surfaceDestroyed 가 돌아간 뒤에는 그 화면을 쓰면 안 되므로)
 */
JNIEXPORT void JNICALL Java_com_camcue_app_NdiNative_recvSetSurface(JNIEnv* env, jclass, jlong handle, jobject surface) {
  auto* r = reinterpret_cast<Receiver*>(handle);
  if (!r) return;
  ANativeWindow* next = surface ? ANativeWindow_fromSurface(env, surface) : nullptr;
  std::unique_lock<std::mutex> lk(r->sLock);
  if (!r->renderAlive) {
    if (next) ANativeWindow_release(next);
    return;
  }
  if (r->pending && r->pendingWindow) ANativeWindow_release(r->pendingWindow);  // 아직 처리 안 된 이전 요청은 대체
  r->pendingWindow = next;
  r->pending = true;
  const uint64_t my = ++r->requestNo;
  if (r->looper) ALooper_wake(r->looper);
  r->sCv.wait_for(lk, std::chrono::seconds(2), [&] { return r->doneNo >= my || !r->renderAlive; });
}

/**
 * [0 연결 수, 1 받은 프레임(NDI), 2 끊긴 프레임(NDI), 3 가로, 4 세로, 5 화면에 낸 프레임,
 *  6 건너뛴 프레임(늦게 몰려와 최신 것으로 대체), 7 예정보다 늦게 온 프레임, 8 지터 흡수 대기(µs),
 *  9 화면 주사율(mHz), 10 영상 fps(×1000), 11 그리기 방식(0 준비, 1 GPU ES3, 2 GPU ES2, 3 CPU),
 *  12 시각 기준(0 timecode, 1 timestamp, 2 도착 시각)]
 */
JNIEXPORT jlongArray JNICALL Java_com_camcue_app_NdiNative_recvStats(JNIEnv* env, jclass, jlong handle) {
  constexpr int kN = 13;
  jlong values[kN] = {0};
  auto* r = reinterpret_cast<Receiver*>(handle);
  if (r) {
    NDIlib_recv_performance_t total;
    NDIlib_recv_performance_t dropped;
    NDIlib_recv_get_performance(r->recv, &total, &dropped);
    values[0] = NDIlib_recv_get_no_connections(r->recv);
    values[1] = total.video_frames;
    values[2] = dropped.video_frames;
    values[3] = r->width;
    values[4] = r->height;
    values[5] = r->shown;
    values[6] = r->skipped;
    values[7] = r->late;
    values[8] = r->extraUs;
    values[9] = r->refreshMilliHz;
    values[10] = r->fpsMilli;
    values[11] = r->renderMode;
    values[12] = r->mediaSource;
  }
  jlongArray out = env->NewLongArray(kN);
  env->SetLongArrayRegion(out, 0, kN, values);
  return out;
}

JNIEXPORT void JNICALL Java_com_camcue_app_NdiNative_recvDestroy(JNIEnv*, jclass, jlong handle) {
  auto* r = reinterpret_cast<Receiver*>(handle);
  if (!r) return;
  r->running = false;
  wakeRender(r);
  if (r->capture.joinable()) r->capture.join();
  if (r->render.joinable()) r->render.join();
  {
    std::lock_guard<std::mutex> g(r->qLock);
    for (auto& q : r->queue) NDIlib_recv_free_video_v2(r->recv, &q.frame);
    r->queue.clear();
  }
  NDIlib_recv_destroy(r->recv);
  delete r;
}

}  // extern "C"
