// CamCue PGM 모니터 — 프레임의 "송신 쪽 시각" 고르기 (표준 C++ 만 사용)
//
// 페이서는 프레임마다 송신 쪽 시각이 일정한 간격이어야 고른 리듬을 만든다.
//  1순위 timecode : OBS(DistroAV) 등은 촬영(렌더) 시각을 넣어 보냄 → 간격이 가장 일정
//  2순위 timestamp: NDI SDK 가 보낼 때 찍는 시각 (송신 PC 사정에 따라 약간 흔들림)
//  3순위 도착 시각 : 둘 다 쓸 수 없을 때 (이 경우 리듬 보정 효과 없음 = 도착 즉시 표시와 같음)
// 간격이 프레임 길이의 정수배(빠진 프레임 허용)에서 크게 벗어나면 "불규칙"으로 보고 다음 순위로 바꾼다.
#pragma once

#include <cmath>
#include <cstdint>
#include <limits>

namespace camcue {

class MediaClock {
 public:
  enum Source { kTimecode = 0, kTimestamp = 1, kArrival = 2 };

  /**
   * timecode·timestamp: NDI 값(100ns 단위), arrival: 도착 시각(ns), frameNs: 프레임 길이(ns, 모르면 0)
   * 반환: 송신 쪽 시각(ns). *rebased = 기준이 바뀌었음 → 이전 프레임과 비교할 수 없으니 페이서·큐를 초기화
   */
  int64_t next(int64_t timecode, int64_t timestamp, int64_t arrival, int64_t frameNs, bool* rebased) {
    *rebased = false;
    const bool tcValid = valid(timecode);
    const bool tsValid = valid(timestamp);
    tc_.add(tcValid, timecode, frameNs);
    ts_.add(tsValid, timestamp, frameNs);

    Source want = src_;
    if (!started_) {
      want = tcValid && frameNs > 0 ? kTimecode : (tsValid && frameNs > 0 ? kTimestamp : kArrival);
    } else if (src_ == kTimecode && (!tcValid || tc_.bad())) {
      want = pickFallback();
    } else if (src_ == kTimestamp && (!tsValid || ts_.bad())) {
      want = pickFallback();
    } else if (src_ != kTimecode && tc_.good()) {
      want = kTimecode;  // 처음엔 없던 timecode 가 일정하게 들어오기 시작함
    } else if (src_ == kArrival && ts_.good()) {
      want = kTimestamp;
    }
    if (!started_ || want != src_) {
      started_ = true;
      src_ = want;
      *rebased = true;
    }
    switch (src_) {
      case kTimecode:
        return timecode * 100;
      case kTimestamp:
        return timestamp * 100;
      default:
        return arrival;
    }
  }

  Source source() const { return src_; }

 private:
  static bool valid(int64_t v) { return v != 0 && v != std::numeric_limits<int64_t>::max(); }

  struct Track {
    bool has = false;
    int64_t last = 0;
    uint32_t bits = 0;  // 최근 16개 간격의 규칙성 (1 = 규칙적)
    int count = 0;

    void add(bool ok, int64_t v, int64_t frameNs) {
      if (!ok) {
        has = false;
        bits = 0;
        count = 0;
        return;
      }
      if (has && frameNs > 0) {
        const double k = static_cast<double>((v - last) * 100) / static_cast<double>(frameNs);
        const double r = std::round(k);
        const bool regular = r >= 1.0 && r <= 8.0 && std::fabs(k - r) < 0.2;
        bits = ((bits << 1) | (regular ? 1u : 0u)) & 0xFFFFu;
        if (count < 16) count++;
      }
      last = v;
      has = true;
    }
    int ones() const {
      int n = 0;
      for (uint32_t b = bits; b; b &= b - 1) n++;
      return n;
    }
    bool good() const { return count >= 8 && ones() * 16 >= count * 12; }  // 75% 이상 규칙적
    bool bad() const { return count >= 8 && ones() * 2 < count; }          // 절반 넘게 불규칙
  };

  Source pickFallback() const {
    if (tc_.good()) return kTimecode;
    if (ts_.good()) return kTimestamp;
    return kArrival;
  }

  Track tc_;
  Track ts_;
  Source src_ = kArrival;
  bool started_ = false;
};

}  // namespace camcue
