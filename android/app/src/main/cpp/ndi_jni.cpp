// CamCue PGM 모니터: NDI® 수신 → 화면(Surface)에 그리기
// NDI® is a registered trademark of Vizrt NDI AB. (https://ndi.video)
//
// Kotlin 쪽(NdiNative.kt)에서 부르는 함수들:
//   소스 찾기(find) · 수신 시작(recv) · 화면 연결(Surface) · 상태(연결 수·프레임 수·끊긴 프레임·해상도)
// 영상은 SDK 에 RGBX 로 변환을 맡기고, 받은 줄을 그대로 ANativeWindow(RGBX_8888) 버퍼에 복사한다.
#include <jni.h>
#include <android/log.h>
#include <android/native_window.h>
#include <android/native_window_jni.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <Processing.NDI.Lib.h>

#define LOG_TAG "CamCueNDI"
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)

namespace {

struct Receiver {
  NDIlib_recv_instance_t recv = nullptr;
  std::thread worker;
  std::atomic<bool> running{true};

  std::mutex windowLock;
  ANativeWindow* window = nullptr;
  int bufferW = 0;
  int bufferH = 0;

  std::atomic<int> width{0};
  std::atomic<int> height{0};
  std::atomic<int64_t> drawn{0};
};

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

void draw(Receiver* r, const NDIlib_video_frame_v2_t& v) {
  if (v.FourCC != NDIlib_FourCC_video_type_RGBX && v.FourCC != NDIlib_FourCC_video_type_RGBA) return;
  if (v.xres <= 0 || v.yres <= 0 || !v.p_data) return;
  r->width = v.xres;
  r->height = v.yres;

  std::lock_guard<std::mutex> lock(r->windowLock);
  if (!r->window) return;
  if (r->bufferW != v.xres || r->bufferH != v.yres) {
    if (ANativeWindow_setBuffersGeometry(r->window, v.xres, v.yres, WINDOW_FORMAT_RGBX_8888) != 0) return;
    r->bufferW = v.xres;
    r->bufferH = v.yres;
  }
  ANativeWindow_Buffer buf;
  if (ANativeWindow_lock(r->window, &buf, nullptr) != 0) return;
  const int srcStride = v.line_stride_in_bytes > 0 ? v.line_stride_in_bytes : v.xres * 4;
  const int dstStride = buf.stride * 4;
  const int rows = std::min(v.yres, buf.height);
  const int bytes = std::min(v.xres, buf.width) * 4;
  auto* dst = static_cast<uint8_t*>(buf.bits);
  for (int y = 0; y < rows; ++y) {
    std::memcpy(dst + static_cast<size_t>(y) * dstStride, v.p_data + static_cast<size_t>(y) * srcStride, bytes);
  }
  ANativeWindow_unlockAndPost(r->window);
  r->drawn++;
}

void loop(Receiver* r) {
  while (r->running) {
    NDIlib_video_frame_v2_t video;
    // 오디오·메타데이터는 받지 않음 (NULL) — 화면 확인용
    const NDIlib_frame_type_e type = NDIlib_recv_capture_v3(r->recv, &video, nullptr, nullptr, 250);
    if (type == NDIlib_frame_type_video) {
      draw(r, video);
      NDIlib_recv_free_video_v2(r->recv, &video);
    } else if (type == NDIlib_frame_type_error) {
      // 연결이 끊긴 직후 등: 곧바로 다시 부르면 CPU 를 계속 씀 → 잠깐 쉬고 다시 (SDK 가 알아서 재연결)
      std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
  }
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
JNIEXPORT jlong JNICALL Java_com_camcue_app_NdiNative_recvCreate(JNIEnv* env, jclass, jbyteArray name, jbyteArray url, jboolean lowBandwidth) {
  const std::string n = bytes(env, name);
  const std::string u = bytes(env, url);
  NDIlib_source_t source;
  source.p_ndi_name = n.c_str();
  source.p_url_address = u.empty() ? nullptr : u.c_str();

  NDIlib_recv_create_v3_t create;
  create.source_to_connect_to = source;
  create.color_format = NDIlib_recv_color_format_RGBX_RGBA;
  create.bandwidth = lowBandwidth ? NDIlib_recv_bandwidth_lowest : NDIlib_recv_bandwidth_highest;
  create.allow_video_fields = false;
  create.p_ndi_recv_name = "CamCue PGM Monitor";

  NDIlib_recv_instance_t recv = NDIlib_recv_create_v3(&create);
  if (!recv) {
    LOGW("NDIlib_recv_create_v3 failed");
    return 0;
  }
  auto* r = new Receiver();
  r->recv = recv;
  r->worker = std::thread(loop, r);
  return reinterpret_cast<jlong>(r);
}

JNIEXPORT void JNICALL Java_com_camcue_app_NdiNative_recvSetSurface(JNIEnv* env, jclass, jlong handle, jobject surface) {
  auto* r = reinterpret_cast<Receiver*>(handle);
  if (!r) return;
  ANativeWindow* next = surface ? ANativeWindow_fromSurface(env, surface) : nullptr;
  std::lock_guard<std::mutex> lock(r->windowLock);
  if (r->window) ANativeWindow_release(r->window);
  r->window = next;
  r->bufferW = 0;
  r->bufferH = 0;
}

/** [연결 수, 받은 영상 프레임, 끊긴 영상 프레임, 가로, 세로, 화면에 그린 프레임] */
JNIEXPORT jlongArray JNICALL Java_com_camcue_app_NdiNative_recvStats(JNIEnv* env, jclass, jlong handle) {
  jlong values[6] = {0, 0, 0, 0, 0, 0};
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
    values[5] = r->drawn;
  }
  jlongArray out = env->NewLongArray(6);
  env->SetLongArrayRegion(out, 0, 6, values);
  return out;
}

JNIEXPORT void JNICALL Java_com_camcue_app_NdiNative_recvDestroy(JNIEnv*, jclass, jlong handle) {
  auto* r = reinterpret_cast<Receiver*>(handle);
  if (!r) return;
  r->running = false;
  if (r->worker.joinable()) r->worker.join();
  {
    std::lock_guard<std::mutex> lock(r->windowLock);
    if (r->window) ANativeWindow_release(r->window);
    r->window = nullptr;
  }
  NDIlib_recv_destroy(r->recv);
  delete r;
}

}  // extern "C"
