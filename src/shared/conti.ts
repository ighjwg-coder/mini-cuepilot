// 콘티 초안 (규칙 기반, AI 없음)
//   순서지 텍스트 → 순서 항목 (곡 / 기도·설교 등)
//   곡마다 가사 텍스트 → 절 구분(빈 줄) → 섹션 판정 (표시가 있으면 표시대로, 없으면 반복되는 절 = 후렴)
//   카메라 규칙(섹션 종류마다 CAM·샷 목록, 차례로 돌려 씀) → 캠큐 큐시트(ServiceInput)
import { z } from 'zod';
import { serviceInputSchema, type ServiceInput } from './schema';
import { MAX_CAMERA, MIN_CAMERA, SHOT_SIZES, type ShotSize } from './types';

// ── 종류 ──
export const SONG_KINDS = {
  INTRO: '전주',
  VERSE: '절',
  PRE: '프리코러스',
  CHORUS: '후렴',
  BRIDGE: '브릿지',
  INST: '간주',
  OUTRO: '후주·엔딩',
} as const;
export const ITEM_KINDS = {
  PRAYER: '기도',
  READING: '성경봉독',
  SERMON: '설교',
  OFFERING: '헌금',
  ANNOUNCE: '광고',
  BLESSING: '축도',
  OTHER: '기타 순서',
} as const;
export type SongKind = keyof typeof SONG_KINDS;
export type ItemKind = keyof typeof ITEM_KINDS;
export type ContiKind = SongKind | ItemKind;
export const SONG_KIND_KEYS = Object.keys(SONG_KINDS) as SongKind[];
export const ITEM_KIND_KEYS = Object.keys(ITEM_KINDS) as ItemKind[];
export const CONTI_KIND_KEYS = [...SONG_KIND_KEYS, ...ITEM_KIND_KEYS] as ContiKind[];
export const CONTI_KIND_LABELS: Record<ContiKind, string> = { ...SONG_KINDS, ...ITEM_KINDS };

// ── 카메라 규칙 ──
export interface ShotRule {
  camera: number;
  shotSize: ShotSize;
  /** cut | auto */
  atemAction: 'cut' | 'auto';
}
export interface ContiRules {
  /** 섹션 종류마다 샷 목록. 같은 종류가 여러 번 나오면 목록을 차례로 돌려 씀 (1절→첫째, 2절→둘째 …) */
  shots: Record<ContiKind, ShotRule[]>;
  /** 곡마다 맨 앞에 전주(INTRO) 큐를 넣을지 */
  addIntro: boolean;
  /** 곡마다 맨 뒤에 엔딩(OUTRO) 큐를 넣을지 */
  addOutro: boolean;
}

const s = (camera: number, shotSize: ShotSize, atemAction: 'cut' | 'auto' = 'cut'): ShotRule => ({ camera, shotSize, atemAction });

/** 임시 기본값 — 팀 규칙을 받으면 바꿈. 화면에서 고쳐 저장할 수 있음 */
export function defaultContiRules(): ContiRules {
  return {
    addIntro: true,
    addOutro: false,
    shots: {
      INTRO: [s(1, 'WS')],
      VERSE: [s(2, 'MS'), s(3, 'MS')],
      PRE: [s(3, 'BS')],
      CHORUS: [s(1, 'WS'), s(2, 'MS')],
      BRIDGE: [s(3, 'CU')],
      INST: [s(4, 'MS')],
      OUTRO: [s(1, 'WS', 'auto')],
      PRAYER: [s(2, 'BS')],
      READING: [s(2, 'MS')],
      SERMON: [s(2, 'MS')],
      OFFERING: [s(1, 'WS')],
      ANNOUNCE: [s(2, 'MS')],
      BLESSING: [s(1, 'WS')],
      OTHER: [s(1, 'WS')],
    },
  };
}

const shotRuleSchema = z.object({
  camera: z.number().int().min(MIN_CAMERA).max(MAX_CAMERA),
  shotSize: z.enum(SHOT_SIZES),
  atemAction: z.enum(['cut', 'auto']),
});
export const contiRulesSchema = z.object({
  addIntro: z.boolean(),
  addOutro: z.boolean(),
  shots: z.object(
    Object.fromEntries(CONTI_KIND_KEYS.map((k) => [k, z.array(shotRuleSchema).min(1, `${CONTI_KIND_LABELS[k]}: 샷이 하나 이상 필요합니다`).max(8)])) as Record<
      ContiKind,
      z.ZodArray<typeof shotRuleSchema>
    >,
  ),
});

// ── 순서지 ──
export interface OrderItem {
  title: string;
  /** SONG 이면 가사로 섹션을 나눔 */
  kind: 'SONG' | ItemKind;
}

const ITEM_KEYWORDS: Array<[ItemKind, RegExp]> = [
  ['BLESSING', /축도/],
  ['PRAYER', /기도/],
  ['READING', /봉독|성경|본문/],
  ['SERMON', /설교|말씀/],
  ['OFFERING', /헌금|봉헌/],
  ['ANNOUNCE', /광고|알림|소식|교회\s*소식/],
  ['OTHER', /환영|인사|영상|입례|송영|신앙고백|사도신경|주기도|폐회|개회|성찬|세례|교독/],
];

export function guessItemKind(line: string): OrderItem['kind'] {
  for (const [kind, re] of ITEM_KEYWORDS) if (re.test(line)) return kind;
  return 'SONG';
}

/** 앞 번호·기호와 뒤 담당자(…… 홍길동) 정리 */
function cleanTitle(line: string): string {
  return line
    .replace(/^\s*(\d+[.)]|[-*•·▶▷■□●○]+)\s*/, '')
    .replace(/\s*(\.{3,}|…+|·{3,}).*$/, '')
    .trim();
}

/**
 * 순서지 텍스트 → 항목. 한 줄 = 한 항목.
 * "찬양: 곡A / 곡B / 곡C" 처럼 한 줄에 여러 곡이면 곡마다 나눔.
 */
export function parseOrder(text: string): OrderItem[] {
  const items: OrderItem[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = cleanTitle(raw);
    if (!line) continue;
    const songList = line.match(/^(?:찬양|경배|찬송|찬양과\s*경배)\s*[:：-]\s*(.+)$/);
    if (songList) {
      for (const t of songList[1].split(/\s*[/,|]\s*/)) if (t.trim()) items.push({ title: t.trim(), kind: 'SONG' });
      continue;
    }
    items.push({ title: line, kind: guessItemKind(line) });
  }
  return items;
}

// ── 가사 ──
const norm = (t: string) => t.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();

/**
 * 가사를 한 번에 붙여넣은 경우: 곡 제목과 같은 줄(공백·기호 무시)에서 다음 곡으로 나눔.
 * 반환: 곡 순서대로 가사 (못 찾은 곡은 '')
 */
export function splitLyricsBySongs(text: string, titles: string[]): string[] {
  const keys = titles.map(norm);
  const out = titles.map(() => '');
  let cur = -1;
  for (const line of text.split(/\r?\n/)) {
    const n = norm(cleanTitle(line));
    const hit = n ? keys.findIndex((k, i) => k && i > cur && (n === k || (n.length >= 2 && (n.includes(k) || k.includes(n)) && n.length <= k.length + 6))) : -1;
    if (hit >= 0) {
      cur = hit;
      continue;
    }
    if (cur >= 0) out[cur] += `${line}\n`;
  }
  return out.map((t) => t.trim());
}

export interface Stanza {
  kind: SongKind;
  /** 큐시트 섹션 이름 (V1, CH, BR …) */
  section: string;
  lines: string[];
}

// 한글은 정규식 \b(단어 경계)가 안 먹으므로 끝을 직접 지정: 공백·숫자·끝
const END = '(?=$|[\\s\\d])';
const label = (body: string) => new RegExp(`^(?:${body})${END}`, 'i');
const LABELS: Array<[SongKind, RegExp]> = [
  ['PRE', label('pre[-\\s]?chorus|프리\\s*코러스|프리코|pre')],
  ['CHORUS', label('chorus|후렴|코러스|ch|refrain')],
  ['BRIDGE', label('bridge|브릿지|브리지|br')],
  ['INST', label('instrumental|inst|간주|interlude')],
  ['INTRO', label('intro|전주')],
  ['OUTRO', label('outro|ending|엔딩|후주|tag|태그')],
  ['VERSE', /^(?:(?:verse|v|절)\s*\d*|\d+\s*절)$/i],
];

/** 절 첫 줄이 "[후렴]", "Chorus", "2절:" 같은 표시면 그 종류 (아니면 null) */
function labelOf(line: string): SongKind | null {
  const t = line.trim().replace(/^[[(（【<]\s*/, '').replace(/\s*[\])）】>:：]\s*$/, '');
  if (t.length > 16) return null;
  for (const [kind, re] of LABELS) if (re.test(t)) return kind;
  return null;
}

/**
 * 가사 → 절(빈 줄로 구분) → 섹션.
 *  - 절 첫 줄에 표시가 있으면 표시대로
 *  - 없으면 반복되는 절 = 후렴(CH), 후렴 바로 앞에 매번 반복되는 다른 절 = 프리코러스(PRE),
 *    후렴이 두 번 나온 뒤 처음 나오는 반복 안 된 절 = 브릿지(BR), 나머지 = 절(V1, V2 …)
 */
export function detectSections(lyrics: string): Stanza[] {
  const blocks = lyrics
    .replace(/\r/g, '')
    .split(/\n\s*\n/)
    .map((b) => b.split('\n').map((l) => l.trim()).filter(Boolean))
    .filter((b) => b.length > 0);

  const raw = blocks.map((lines) => {
    const kind = labelOf(lines[0]);
    const body = kind && lines.length > 1 ? lines.slice(1) : lines;
    // "(후렴)" 처럼 표시 한 줄만 있는 절 = 앞에서 나온 그 섹션을 반복하라는 뜻
    return { label: kind, bare: !!kind && lines.length === 1, lines: body, key: norm(body.join('')) };
  });

  // 후렴을 한 번만 적고 뒤에서는 "(후렴)" 으로만 쓴 가사: 표시 없는 둘째 절(1절 다음)을 후렴으로 보고 그 가사를 이어 씀
  if (raw.some((r) => r.bare && r.label === 'CHORUS') && !raw.some((r) => !r.bare && r.label === 'CHORUS')) {
    const firstBare = raw.findIndex((r) => r.bare);
    const chorus = raw.find((r, i) => i >= 1 && i < firstBare && !r.label);
    if (chorus) {
      chorus.label = 'CHORUS';
      for (const r of raw) if (r.bare && r.label === 'CHORUS') Object.assign(r, { lines: chorus.lines, key: chorus.key });
    }
  }

  const count = new Map<string, number>();
  for (const r of raw) count.set(r.key, (count.get(r.key) ?? 0) + 1);
  const repeated = [...count.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);
  // 가장 많이 반복된 절 = 후렴. 같은 횟수가 여럿이면 "늘 다른 반복 절 바로 뒤에 오는" 쪽이 후렴 (앞쪽은 프리코러스)
  const tied = repeated.filter(([, n]) => n === repeated[0]?.[1]).map(([k]) => k);
  const alwaysFollowedBy = (k: string) => {
    const next = raw.flatMap((r, i) => (r.key === k ? [raw[i + 1]?.key ?? ''] : []));
    return next.length > 0 && next.every((n) => n === next[0] && n !== k && tied.includes(n)) ? next[0] : null;
  };
  const chorusKey = tied.length > 1 ? (tied.map(alwaysFollowedBy).find((k) => k) ?? tied[0]) : (tied[0] ?? null);
  // 프리코러스: 후렴 바로 앞에 매번 오는, 반복되는 다른 절
  let preKey: string | null = null;
  if (chorusKey) {
    const before = raw.map((r, i) => (raw[i + 1]?.key === chorusKey ? r.key : null)).filter((k): k is string => !!k && k !== chorusKey);
    if (before.length >= 2 && before.every((k) => k === before[0])) preKey = before[0];
  }

  let verse = 0;
  let chorusSeen = 0;
  let bridgeUsed = false;
  return raw.map((r) => {
    let kind: SongKind;
    if (r.label) kind = r.label;
    else if (chorusKey && r.key === chorusKey) kind = 'CHORUS';
    else if (preKey && r.key === preKey) kind = 'PRE';
    else if (!bridgeUsed && chorusSeen >= 2 && (count.get(r.key) ?? 0) === 1) kind = 'BRIDGE';
    else kind = 'VERSE';
    if (kind === 'CHORUS') chorusSeen++;
    if (kind === 'BRIDGE') bridgeUsed = true;
    if (kind === 'VERSE') verse++;
    return { kind, section: sectionCode(kind, verse), lines: r.lines };
  });
}

export function sectionCode(kind: SongKind, verseNo = 1): string {
  return { INTRO: 'INTRO', VERSE: `V${Math.max(1, verseNo)}`, PRE: 'PRE', CHORUS: 'CH', BRIDGE: 'BR', INST: 'INST', OUTRO: 'OUTRO' }[kind];
}

/** 섹션 종류를 바꾼 뒤 절 번호(V1, V2 …)를 다시 매김 */
export function renumber(stanzas: Array<Omit<Stanza, 'section'> & { section?: string }>): Stanza[] {
  let verse = 0;
  return stanzas.map((st) => {
    if (st.kind === 'VERSE') verse++;
    return { kind: st.kind, lines: st.lines, section: sectionCode(st.kind, verse) };
  });
}

// ── 큐시트 만들기 ──
export interface ContiItem {
  title: string;
  kind: 'SONG' | ItemKind;
  /** 곡일 때 섹션 (가사가 없으면 빈 배열 → 곡 전체 큐 하나) */
  stanzas: Stanza[];
}

const MAX_NOTE = 60;
const noteOf = (label: string, line: string | undefined) => {
  const t = line ? `${label} · ${line}` : label;
  return t.length > MAX_NOTE ? `${t.slice(0, MAX_NOTE - 1)}…` : t;
};

export function buildContiService(title: string, date: string | null, items: ContiItem[], rules: ContiRules): ServiceInput {
  const used: Partial<Record<ContiKind, number>> = {};
  const pick = (kind: ContiKind): ShotRule => {
    const list = rules.shots[kind];
    const i = used[kind] ?? 0;
    used[kind] = i + 1;
    return list[i % list.length];
  };
  const cue = (kind: ContiKind, section: string | null, note: string) => {
    const r = pick(kind);
    return { camera: r.camera, shotSize: r.shotSize, atemAction: r.atemAction, section, note };
  };

  const acts = items.map((item) => {
    if (item.kind !== 'SONG') {
      return { title: item.title, mode: 'MANUAL' as const, cues: [cue(item.kind, null, ITEM_KINDS[item.kind])] };
    }
    // 곡마다 순서를 처음부터 다시 (1절은 언제나 VERSE 첫째 샷)
    for (const k of SONG_KIND_KEYS) used[k] = 0;
    const cues = [];
    if (rules.addIntro && item.stanzas[0]?.kind !== 'INTRO') cues.push(cue('INTRO', 'INTRO', '전주'));
    if (item.stanzas.length === 0) cues.push(cue('VERSE', 'V1', '가사 없음'));
    for (const st of item.stanzas) cues.push(cue(st.kind, st.section, noteOf(st.section, st.lines[0])));
    if (rules.addOutro && item.stanzas.at(-1)?.kind !== 'OUTRO') cues.push(cue('OUTRO', 'OUTRO', '엔딩'));
    return { title: item.title, mode: 'SECTION' as const, cues };
  });

  return serviceInputSchema.parse({ title, date, acts: acts.map((a) => ({ ...a, title: a.title.slice(0, 100) })) });
}
