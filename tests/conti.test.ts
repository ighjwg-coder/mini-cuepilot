// 콘티 초안 (규칙 기반): 순서지 · 가사 섹션 판정 · 큐시트 만들기
import { describe, expect, it } from 'vitest';
import {
  buildContiService,
  contiRulesSchema,
  defaultContiRules,
  detectSections,
  parseOrder,
  renumber,
  splitLyricsBySongs,
} from '../src/shared/conti';

const V1 = '주의 이름 높이며\n주를 찬양합니다';
const V2 = '주의 사랑 크시니\n내 맘 기뻐합니다';
const CH = '오 주님 나의 주\n영원히 찬양해';
const BR = '나 주님만 따르리\n나 주님만 섬기리';

describe('순서지', () => {
  it('한 줄 = 한 항목, 번호·담당자 정리, 기도·설교 등은 종류로', () => {
    const items = parseOrder(`1. 찬양: 주의 이름 높이며 / 은혜 / 예수 사랑해요
2. 대표기도 ........ 김OO 장로
3. 성경봉독 …… 사회자
4. 설교  "믿음의 사람"
5. 헌금
6. 광고
7. 축도`);
    expect(items).toEqual([
      { title: '주의 이름 높이며', kind: 'SONG' },
      { title: '은혜', kind: 'SONG' },
      { title: '예수 사랑해요', kind: 'SONG' },
      { title: '대표기도', kind: 'PRAYER' },
      { title: '성경봉독', kind: 'READING' },
      { title: '설교  "믿음의 사람"', kind: 'SERMON' },
      { title: '헌금', kind: 'OFFERING' },
      { title: '광고', kind: 'ANNOUNCE' },
      { title: '축도', kind: 'BLESSING' },
    ]);
  });

  it('특송·곡 이름만 있는 줄은 곡', () => {
    expect(parseOrder('특송 - 나의 갈 길 다 가도록\n- 주 품에').map((i) => i.kind)).toEqual(['SONG', 'SONG']);
  });
});

describe('가사 → 섹션', () => {
  it('표시가 없으면 반복되는 절 = 후렴, 후렴 두 번 뒤 처음 나온 절 = 브릿지', () => {
    const st = detectSections([V1, CH, V2, CH, BR, CH].join('\n\n'));
    expect(st.map((x) => x.section)).toEqual(['V1', 'CH', 'V2', 'CH', 'BR', 'CH']);
    expect(st[0].lines).toEqual(['주의 이름 높이며', '주를 찬양합니다']);
  });

  it('후렴 앞에 매번 같은 절이 오면 프리코러스', () => {
    const PRE = '날 위해 오신 주\n날 살리신 주';
    expect(detectSections([V1, PRE, CH, V2, PRE, CH].join('\n\n')).map((x) => x.section)).toEqual(['V1', 'PRE', 'CH', 'V2', 'PRE', 'CH']);
  });

  it('반복이 없으면 1절, 2절 …', () => {
    expect(detectSections([V1, V2, BR].join('\n\n')).map((x) => x.section)).toEqual(['V1', 'V2', 'V3']);
  });

  it('[후렴] · Chorus · 2절: 같은 표시가 있으면 표시대로 (표시 줄은 가사에서 뺌)', () => {
    const st = detectSections(`[1절]\n${V1}\n\n[후렴]\n${CH}\n\nVerse 2\n${V2}\n\nChorus\n${CH}\n\n브릿지:\n${BR}`);
    expect(st.map((x) => x.section)).toEqual(['V1', 'CH', 'V2', 'CH', 'BR']);
    expect(st[1].lines[0]).toBe('오 주님 나의 주');
  });

  it('"(후렴)" 한 줄만 써 둔 반복 표시도 후렴', () => {
    expect(detectSections(`${V1}\n\n${CH}\n\n${V2}\n\n(후렴)`).map((x) => x.section)).toEqual(['V1', 'CH', 'V2', 'CH']);
  });

  it('띄어쓰기·문장부호가 달라도 같은 절로 봄, 빈 줄 여러 개 무시', () => {
    expect(detectSections(`${V1}\n\n\n${CH}\n\n${V2}\n\n오 주님, 나의 주!\n영원히  찬양해`).map((x) => x.section)).toEqual(['V1', 'CH', 'V2', 'CH']);
  });

  it('종류를 바꾸면 절 번호를 다시 매김', () => {
    const st = detectSections([V1, V2, V2].join('\n\n'));
    expect(st.map((x) => x.section)).toEqual(['V1', 'CH', 'CH']);
    expect(renumber([{ ...st[0], kind: 'INTRO' }, { ...st[1], kind: 'VERSE' }, st[2]]).map((x) => x.section)).toEqual(['INTRO', 'V1', 'CH']);
  });
});

describe('가사 한 번에 붙여넣기', () => {
  it('곡 제목 줄에서 나눔 (번호·기호·띄어쓰기 무시)', () => {
    const text = `1. 주의 이름 높이며\n${V1}\n\n${CH}\n\n2) 은혜\n${V2}\n\n[예수사랑해요]\n${BR}`;
    const parts = splitLyricsBySongs(text, ['주의 이름 높이며', '은혜', '예수 사랑해요']);
    expect(parts[0]).toBe(`${V1}\n\n${CH}`);
    expect(parts[1]).toBe(V2);
    expect(parts[2]).toBe(BR);
  });

  it('제목을 못 찾은 곡은 빈칸', () => {
    expect(splitLyricsBySongs(`은혜\n${V1}`, ['주의 이름 높이며', '은혜'])).toEqual(['', V1]);
  });
});

describe('큐시트 만들기', () => {
  it('곡 = SECTION 순서, 섹션마다 큐 하나, 같은 종류는 샷 목록을 차례로', () => {
    const rules = defaultContiRules();
    const svc = buildContiService('주일 2부', '2026-12-13', [
      { title: '주의 이름 높이며', kind: 'SONG', stanzas: detectSections([V1, CH, V2, CH].join('\n\n')) },
      { title: '대표기도', kind: 'PRAYER', stanzas: [] },
    ], rules);
    expect(svc.title).toBe('주일 2부');
    const [song, prayer] = svc.acts;
    expect(song.mode).toBe('SECTION');
    expect(song.cues.map((c) => `${c.section}:${c.camera}${c.shotSize}`)).toEqual(['INTRO:1WS', 'V1:2MS', 'CH:1WS', 'V2:3MS', 'CH:2MS']);
    expect(song.cues[1].note).toBe('V1 · 주의 이름 높이며');
    expect(prayer).toMatchObject({ title: '대표기도', mode: 'MANUAL' });
    expect(prayer.cues).toHaveLength(1);
    expect(prayer.cues[0]).toMatchObject({ camera: 2, shotSize: 'BS', note: '기도' });
  });

  it('곡마다 1절은 언제나 첫째 샷 · 가사가 없으면 큐 하나', () => {
    const rules = { ...defaultContiRules(), addIntro: false };
    const svc = buildContiService('A', null, [
      { title: '곡1', kind: 'SONG', stanzas: detectSections([V1, V2].join('\n\n')) },
      { title: '곡2', kind: 'SONG', stanzas: detectSections(V1) },
      { title: '곡3', kind: 'SONG', stanzas: [] },
    ], rules);
    expect(svc.acts.map((a) => a.cues.map((c) => c.camera))).toEqual([[2, 3], [2], [2]]);
    expect(svc.acts[2].cues[0].note).toBe('가사 없음');
  });

  it('규칙 검증: 종류마다 샷 하나 이상', () => {
    expect(contiRulesSchema.safeParse(defaultContiRules()).success).toBe(true);
    const bad = defaultContiRules();
    bad.shots.CHORUS = [];
    expect(contiRulesSchema.safeParse(bad).success).toBe(false);
  });
});

describe('카메라 규칙 · HTTP', () => {
  it('없으면 기본값, 저장하면 파일에 남고 잘못된 값은 400', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const Fastify = (await import('fastify')).default;
    const { registerContiRoutes, loadContiRules } = await import('../src/server/contiRules');
    const dir = mkdtempSync(join(tmpdir(), 'camcue-conti-'));
    try {
      const path = join(dir, 'conti-rules.json');
      const app = Fastify();
      registerContiRoutes(app as never, path);
      await app.ready();
      expect((await app.inject({ method: 'GET', url: '/api/conti/rules' })).json()).toEqual(defaultContiRules());

      const rules = defaultContiRules();
      rules.shots.CHORUS = [{ camera: 5, shotSize: 'LS', atemAction: 'auto' }];
      expect((await app.inject({ method: 'PUT', url: '/api/conti/rules', payload: rules })).statusCode).toBe(200);
      expect(loadContiRules(path).shots.CHORUS[0].camera).toBe(5);

      const bad = { ...rules, shots: { ...rules.shots, VERSE: [{ camera: 9, shotSize: 'MS', atemAction: 'cut' }] } };
      expect((await app.inject({ method: 'PUT', url: '/api/conti/rules', payload: bad })).statusCode).toBe(400);
      await app.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
