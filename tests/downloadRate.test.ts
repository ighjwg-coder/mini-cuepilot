import { describe, expect, it } from 'vitest';
import { bytesPerSecond, formatRate, pushSample, remainingText, WINDOW_MS, type RateSample } from '../web/src/lib/downloadRate';

const MB = 1048576;

describe('앱 업데이트 받기 속도·남은 시간', () => {
  it('표본이 모자라거나 구간이 짧으면 계산하지 않음', () => {
    expect(bytesPerSecond([])).toBeNull();
    expect(bytesPerSecond([{ t: 0, received: 0 }])).toBeNull();
    expect(bytesPerSecond([{ t: 0, received: 0 }, { t: 500, received: MB }])).toBeNull();
  });

  it('최근 구간 평균 속도', () => {
    let s: RateSample[] = [];
    for (let i = 0; i <= 20; i++) s = pushSample(s, { t: i * 500, received: i * 500 * 2048 }); // 2 MB/s (2048 B/ms)
    expect(bytesPerSecond(s)).toBeCloseTo(2 * 1000 * 1024, -2);
    // 창 밖 표본은 버림 (시작점용 하나만 남김)
    expect(s[s.length - 1].t - s[1].t).toBeLessThan(WINDOW_MS);
  });

  it('느려지면 최근 값으로 따라감', () => {
    let s: RateSample[] = [];
    let r = 0;
    for (let t = 0; t <= 10000; t += 500) {
      r += t < 5000 ? 5 * MB * 0.5 : 0.5 * MB * 0.5;
      s = pushSample(s, { t, received: r });
    }
    expect(bytesPerSecond(s)! / MB).toBeCloseTo(0.5, 1);
  });

  it('받은 양이 줄면(다시 시작) 처음부터', () => {
    let s: RateSample[] = [{ t: 0, received: 0 }, { t: 1000, received: 10 * MB }];
    s = pushSample(s, { t: 1500, received: 1000 });
    expect(s).toEqual([{ t: 1500, received: 1000 }]);
  });

  it('표시 문구', () => {
    expect(formatRate(2.34 * MB)).toBe('2.3 MB/s');
    expect(formatRate(300 * 1024)).toBe('300 KB/s');
    expect(remainingText(0, 30 * MB, 3 * MB)).toBe('약 10초');
    expect(remainingText(0, 30 * MB, 0.25 * MB)).toBe('약 2분');
    expect(remainingText(0, 30 * MB, 0.2 * MB)).toBe('약 2분 30초');
    expect(remainingText(0, 30 * MB, null)).toBeNull();
    expect(remainingText(0, 30 * MB, 0)).toBeNull();
    expect(remainingText(10, 0, MB)).toBeNull();
    expect(remainingText(0, 30 * MB, 1000)).toBe('1시간 넘게');
  });
});
