// CamCue PGM 모니터 — 프레임 페이서 (표준 C++ 만 사용: 안드로이드·PC 시험 공용)
//
// 왜 필요한가
//   Wi-Fi 로 오는 NDI® 프레임은 고른 간격으로 도착하지 않는다 (늦게 오거나 몇 장이 몰려 옴).
//   도착하자마자 화면에 내면 어떤 프레임은 화면 주사(vsync) 1번, 어떤 건 3번 머물러
//   정지 화면에선 티가 안 나지만 디졸브·카메라 움직임에서 "덜컥거림"으로 보인다.
//
// 하는 일
//   - 프레임마다 송신 쪽 시각(media)이 있다 → 화면에 낼 시각 = media + offset (이 기기 시계)
//     media 간격은 일정하므로 vsync 에 맞춰 일정한 리듬으로 나간다.
//   - offset 은 "최근 몇 초 동안 거의 모든 프레임이 제때 도착했을" 최소값으로 자동 조절
//     (늦는 프레임이 많아지면 바로 늘리고, 네트워크가 안정되면 천천히 줄인다 → 지연이 필요 이상 쌓이지 않음)
//   - vsync 마다: 낼 시각이 지난 프레임 중 가장 최신 것을 고른다 → 크게 늦어 몰려온 프레임은 건너뛰어
//     지연이 누적되지 않는다.
#pragma once

#include <algorithm>
#include <cstdint>
#include <deque>
#include <utility>
#include <vector>

namespace camcue {

class FramePacer {
 public:
  struct Config {
    double quantile;          // 최근 창에서 이 비율의 프레임이 제때 오게 여유를 잡음 (1.0 = 최댓값, 0 = 여유 없음)
    int64_t guardNs;          // 도착 → 다음 vsync 처리까지 최소 여유
    int64_t maxExtraNs;       // 지터 여유 상한
    int64_t windowNs;         // 통계 창 길이
    int64_t releasePerSecNs;  // 여유를 줄일 때 초당 최대 감소량 (리듬이 자주 흔들리지 않게)
    int64_t snapNs;           // 필요한 여유보다 이만큼 넘게 기다리고 있으면 한 번에 줄임 (연결 직후·큰 지연이 지나간 뒤)
  };

  /** 기본: 95% 프레임이 제때 오도록 (가끔 튀는 큰 지연은 건너뛰기로 처리 → 지연 최소 유지) */
  static Config balanced() { return Config{0.95, 2000000, 120000000, 3000000000, 2000000, 40000000}; }
  /** 여유 없음: 도착 즉시와 거의 같은 지연 (리듬 보정은 하되 늦는 프레임은 그대로 늦음) */
  static Config minimal() { return Config{0.0, 2000000, 0, 3000000000, 2000000, 40000000}; }
  /** 넉넉히: 최근 창의 최대 지터까지 흡수 (불안정한 Wi-Fi) */
  static Config smooth() { return Config{1.0, 4000000, 250000000, 5000000000, 1000000, 80000000}; }

  explicit FramePacer(Config c = balanced()) : cfg_(c) {}

  void setConfig(Config c) { cfg_ = c; }

  void reset() {
    ready_ = false;
    warm_ = false;
    window_.clear();
    offset_ = 0;
    base_ = 0;
  }

  /**
   * 프레임 도착. media = 송신 쪽 시각(ns), arrival = 이 기기 도착 시각(ns, CLOCK_MONOTONIC)
   * 반환 true = 시간축이 끊겨(소스 재시작 등) 새로 맞춤 → 큐에 남은 이전 프레임은 버릴 것
   */
  bool onArrival(int64_t media, int64_t arrival) {
    const int64_t need = arrival - media + cfg_.guardNs;
    bool restarted = false;
    if (ready_) {
      // 시간축 끊김: 송신 시각이 뒤로 가거나 크게 건너뜀, 또는 지연이 1초 넘게 바뀜
      if (media < lastMedia_ - 1000000000LL || media > lastMedia_ + 3000000000LL ||
          need > lastNeed_ + 1000000000LL || need < lastNeed_ - 1000000000LL) {
        reset();
        restarted = true;
      }
    }
    lastMedia_ = media;
    lastNeed_ = need;
    if (!ready_) {
      ready_ = true;
      warm_ = false;
      offset_ = need;
      base_ = need;
      lastArrival_ = arrival;
      startArrival_ = arrival;
      return restarted;
    }
    if (!warm_) {
      // 연결 직후 0.5초: 첫 프레임들은 연결 준비로 크게 늦거나 몰려 오므로 통계에 넣지 않고 오는 대로 낸다
      offset_ = need;
      base_ = need;
      lastArrival_ = arrival;
      if (arrival - startArrival_ >= kWarmupNs) warm_ = true;
      return restarted;
    }
    if (need > offset_) late_++;

    window_.emplace_back(arrival, need);
    while (!window_.empty() && window_.front().first < arrival - cfg_.windowNs) window_.pop_front();

    scratch_.clear();
    for (const auto& w : window_) scratch_.push_back(w.second);
    base_ = *std::min_element(scratch_.begin(), scratch_.end());
    int64_t target;
    if (cfg_.quantile >= 1.0) {
      target = *std::max_element(scratch_.begin(), scratch_.end());
    } else if (cfg_.quantile <= 0.0) {
      target = base_;
    } else {
      const size_t k = std::min(scratch_.size() - 1, static_cast<size_t>(cfg_.quantile * static_cast<double>(scratch_.size())));
      std::nth_element(scratch_.begin(), scratch_.begin() + static_cast<long>(k), scratch_.end());
      target = scratch_[k];
    }
    target = std::min(target, base_ + cfg_.maxExtraNs);

    if (target > offset_) {
      offset_ = target;  // 늦는 프레임이 많아짐 → 바로 늘림
    } else if (offset_ - target > cfg_.snapNs) {
      offset_ = target;  // 크게 늦던 구간이 지나감 → 한 번에 줄임 (밀린 프레임은 건너뜀)
    } else {
      const int64_t dt = std::max<int64_t>(0, arrival - lastArrival_);
      const int64_t allowed = static_cast<int64_t>(static_cast<double>(cfg_.releasePerSecNs) * static_cast<double>(dt) / 1e9);
      offset_ = std::max(target, offset_ - allowed);  // 안정됨 → 천천히 줄임
    }
    lastArrival_ = arrival;
    return restarted;
  }

  /** 이 프레임을 vsync 시각에 낼 때가 됐는지 */
  bool due(int64_t media, int64_t vsync) const { return ready_ && media + offset_ <= vsync; }

  /**
   * media 오름차순 큐에서, vsync 시각에 낼 프레임 인덱스 (-1 = 아직 없음 → 지금 화면 유지).
   * 그보다 앞의 프레임은 건너뛸(버릴) 프레임이다.
   */
  template <class Queue, class GetMedia>
  int pick(const Queue& q, GetMedia mediaOf, int64_t vsync) const {
    int idx = -1;
    for (int i = 0; i < static_cast<int>(q.size()); ++i) {
      if (!due(mediaOf(q[static_cast<size_t>(i)]), vsync)) break;
      idx = i;
    }
    return idx;
  }

  bool ready() const { return ready_; }
  /** 가장 빨리 온 프레임 대비, 지터 흡수용으로 더 기다리는 시간 (ns) */
  int64_t extraNs() const { return ready_ ? offset_ - base_ : 0; }
  int64_t offsetNs() const { return offset_; }
  /** 예정 시각보다 늦게 도착한 프레임 수 (누적) */
  int64_t lateCount() const { return late_; }

 private:
  Config cfg_;
  bool ready_ = false;
  int64_t offset_ = 0;
  int64_t base_ = 0;
  int64_t lastArrival_ = 0;
  int64_t startArrival_ = 0;
  bool warm_ = false;
  static constexpr int64_t kWarmupNs = 500000000;
  int64_t lastMedia_ = 0;
  int64_t lastNeed_ = 0;
  int64_t late_ = 0;
  std::deque<std::pair<int64_t, int64_t>> window_;  // (도착 시각, 필요한 offset)
  std::vector<int64_t> scratch_;
};

}  // namespace camcue
