// 콘티 초안 (규칙 기반, AI 없음): 순서지 + 곡별 가사 → 섹션 판정 → 카메라 규칙 → 캠큐 큐시트
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  buildContiService,
  CONTI_KIND_LABELS,
  defaultContiRules,
  detectSections,
  ITEM_KIND_KEYS,
  ITEM_KINDS,
  parseOrder,
  renumber,
  SONG_KIND_KEYS,
  SONG_KINDS,
  splitLyricsBySongs,
  type ContiItem,
  type ContiKind,
  type ContiRules,
  type ItemKind,
  type ShotRule,
  type SongKind,
  type Stanza,
} from '@shared/conti';
import { MAX_CAMERA, SHOT_SIZES, type ShotSize } from '@shared/types';
import { TopBar } from '../components/TopBar';
import { api } from '../lib/api';
import './conti.css';

interface DraftItem {
  title: string;
  kind: 'SONG' | ItemKind;
  lyrics: string;
  /** 사용자가 바꾼 섹션 종류 (절 순서대로). null = 자동 판정 그대로 */
  kinds: SongKind[] | null;
}
interface Draft {
  title: string;
  date: string;
  orderText: string;
  items: DraftItem[];
}

const STORE_KEY = 'camcue.contiDraft';
const CAMS = Array.from({ length: MAX_CAMERA }, (_, i) => i + 1);

function nextSunday() {
  const d = new Date();
  d.setDate(d.getDate() + ((7 - d.getDay()) % 7));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) return JSON.parse(raw) as Draft;
  } catch {
    /* 저장소를 못 쓰는 환경: 새로 시작 */
  }
  return { title: '주일예배', date: nextSunday(), orderText: '', items: [] };
}

function stanzasOf(item: DraftItem): Stanza[] {
  const auto = detectSections(item.lyrics);
  if (!item.kinds || item.kinds.length !== auto.length) return auto;
  return renumber(auto.map((st, i) => ({ ...st, kind: item.kinds![i] })));
}

export function ContiPage() {
  const navigate = useNavigate();
  const [draft, setDraft] = useState<Draft>(loadDraft);
  const [bulk, setBulk] = useState('');
  const [rules, setRules] = useState<ContiRules>(defaultContiRules);
  const [rulesDirty, setRulesDirty] = useState(false);
  const [showRules, setShowRules] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.contiRules().then(setRules).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(draft));
    } catch {
      /* 저장 못 해도 화면은 동작 */
    }
  }, [draft]);

  const setItems = (fn: (items: DraftItem[]) => DraftItem[]) => setDraft((d) => ({ ...d, items: fn(d.items) }));
  const setItem = (i: number, patch: Partial<DraftItem>) => setItems((items) => items.map((it, j) => (j === i ? { ...it, ...patch } : it)));

  const readOrder = () => {
    const parsed = parseOrder(draft.orderText);
    if (parsed.length === 0) return setError('순서지에서 읽을 줄이 없습니다');
    // 이미 넣어 둔 가사는 제목이 같으면 유지
    setItems((old) => parsed.map((p) => ({ ...p, lyrics: old.find((o) => o.title === p.title)?.lyrics ?? '', kinds: null })));
    setNotice(`순서 ${parsed.length}개를 읽었습니다. 곡/순서 종류가 틀리면 고쳐 주세요.`);
  };

  const songIdx = draft.items.map((it, i) => (it.kind === 'SONG' ? i : -1)).filter((i) => i >= 0);
  const splitBulk = () => {
    const parts = splitLyricsBySongs(bulk, songIdx.map((i) => draft.items[i].title));
    const found = parts.filter(Boolean).length;
    setItems((items) => items.map((it, i) => (songIdx.includes(i) ? { ...it, lyrics: parts[songIdx.indexOf(i)] || it.lyrics, kinds: null } : it)));
    setNotice(`곡 ${songIdx.length}개 중 ${found}개의 가사를 찾았습니다.${found < songIdx.length ? ' 못 찾은 곡은 아래에서 직접 붙여 넣어 주세요.' : ''}`);
  };

  const contiItems: ContiItem[] = useMemo(
    () => draft.items.map((it) => ({ title: it.title.trim() || '(제목 없음)', kind: it.kind, stanzas: it.kind === 'SONG' ? stanzasOf(it) : [] })),
    [draft.items],
  );
  const preview = useMemo(() => {
    try {
      return { service: buildContiService(draft.title.trim() || '예배', draft.date || null, contiItems, rules), error: null };
    } catch (e) {
      return { service: null, error: (e as Error).message };
    }
  }, [contiItems, rules, draft.title, draft.date]);

  const create = async () => {
    if (!preview.service) return;
    setBusy(true);
    try {
      const svc = await api.importService(preview.service);
      navigate(`/editor/${svc.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // ── 규칙 편집 ──
  const setShots = (kind: ContiKind, shots: ShotRule[]) => {
    setRules((r) => ({ ...r, shots: { ...r.shots, [kind]: shots } }));
    setRulesDirty(true);
  };
  const saveRules = async () => {
    try {
      setRules(await api.saveContiRules(rules));
      setRulesDirty(false);
      setNotice('카메라 규칙을 저장했습니다');
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const resetRules = async () => {
    if (!confirm('카메라 규칙을 기본값으로 되돌릴까요? (저장을 눌러야 반영)')) return;
    setRules(await api.defaultContiRules());
    setRulesDirty(true);
  };

  const cueCount = preview.service?.acts.reduce((n, a) => n + a.cues.length, 0) ?? 0;

  return (
    <>
      <TopBar>
        <button className="primary" onClick={create} disabled={busy || !preview.service || draft.items.length === 0}>
          {busy ? '만드는 중…' : `캠큐 큐시트 만들기 (큐 ${cueCount}개)`}
        </button>
      </TopBar>
      <main className="conti">
        {error && (
          <p className="badge conti-msg error" onClick={() => setError(null)}>
            ⚠️ {error}
          </p>
        )}
        {notice && (
          <p className="badge conti-msg" onClick={() => setNotice(null)}>
            {notice}
          </p>
        )}

        <section className="conti-card">
          <h2>1. 행사 · 순서지</h2>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <label className="conti-field">
              행사 이름
              <input value={draft.title} maxLength={100} onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))} />
            </label>
            <label className="conti-field">
              날짜
              <input type="date" value={draft.date} onChange={(e) => setDraft((d) => ({ ...d, date: e.target.value }))} />
            </label>
          </div>
          <label className="conti-field">
            순서지 붙여넣기 (한 줄 = 한 순서, "찬양: 곡1 / 곡2" 처럼 한 줄에 여러 곡도 됨)
            <textarea
              rows={7}
              value={draft.orderText}
              placeholder={'1. 찬양: 주의 이름 높이며 / 은혜\n2. 대표기도 ...... 김OO 장로\n3. 성경봉독\n4. 설교\n5. 축도'}
              onChange={(e) => setDraft((d) => ({ ...d, orderText: e.target.value }))}
            />
          </label>
          <div className="row" style={{ gap: 8 }}>
            <button className="primary" onClick={readOrder}>
              순서 읽기
            </button>
            <button onClick={() => setItems((items) => [...items, { title: '', kind: 'SONG', lyrics: '', kinds: null }])}>+ 순서 추가</button>
            {draft.items.length > 0 && (
              <button
                onClick={() => {
                  if (confirm('순서와 가사를 모두 지울까요?')) setDraft((d) => ({ ...d, orderText: '', items: [] }));
                }}
              >
                모두 지우기
              </button>
            )}
          </div>
        </section>

        {draft.items.length > 0 && (
          <section className="conti-card">
            <h2>2. 가사 · 섹션</h2>
            {songIdx.length > 0 && (
              <details className="conti-bulk">
                <summary>가사 파일을 한 번에 붙여넣기 (곡 제목 줄에서 곡마다 나눔)</summary>
                <textarea rows={8} value={bulk} onChange={(e) => setBulk(e.target.value)} placeholder="가사 텍스트 전체를 붙여 넣으세요" />
                <button className="primary" onClick={splitBulk} disabled={!bulk.trim()}>
                  곡별로 나누기
                </button>
              </details>
            )}

            <ol className="conti-items">
              {draft.items.map((it, i) => {
                const stanzas = contiItems[i].stanzas;
                return (
                  <li key={i} className="conti-item">
                    <div className="row" style={{ gap: 6 }}>
                      <select
                        value={it.kind}
                        onChange={(e) => setItem(i, { kind: e.target.value as DraftItem['kind'], kinds: null })}
                      >
                        <option value="SONG">🎵 곡</option>
                        {ITEM_KIND_KEYS.map((k) => (
                          <option key={k} value={k}>
                            {ITEM_KINDS[k]}
                          </option>
                        ))}
                      </select>
                      <input className="conti-title" value={it.title} placeholder="제목" onChange={(e) => setItem(i, { title: e.target.value })} />
                      {it.kind === 'SONG' && (
                        <button onClick={() => setOpen(open === i ? null : i)}>
                          {it.lyrics.trim() ? `가사 · 섹션 ${stanzas.length}개` : '가사 넣기'} {open === i ? '▲' : '▼'}
                        </button>
                      )}
                      <button title="위로" disabled={i === 0} onClick={() => setItems((items) => swap(items, i, i - 1))}>
                        ↑
                      </button>
                      <button title="아래로" disabled={i === draft.items.length - 1} onClick={() => setItems((items) => swap(items, i, i + 1))}>
                        ↓
                      </button>
                      <button className="danger" title="이 순서 빼기" onClick={() => setItems((items) => items.filter((_, j) => j !== i))}>
                        ✕
                      </button>
                    </div>
                    {it.kind === 'SONG' && !it.lyrics.trim() && open !== i && <small className="muted">가사가 없으면 곡 전체를 큐 하나로 만듭니다</small>}
                    {it.kind === 'SONG' && open === i && (
                      <div className="conti-lyrics">
                        <textarea
                          rows={10}
                          value={it.lyrics}
                          placeholder={'절과 절 사이는 빈 줄로 띄워 주세요.\n[후렴], 2절 같은 표시가 있으면 그대로 씁니다.'}
                          onChange={(e) => setItem(i, { lyrics: e.target.value, kinds: null })}
                        />
                        <div className="conti-stanzas">
                          {stanzas.length === 0 && <p className="muted">가사를 넣으면 여기에 섹션이 나옵니다</p>}
                          {stanzas.map((st, k) => (
                            <div key={k} className={`conti-stanza kind-${st.kind}`}>
                              <select
                                value={st.kind}
                                onChange={(e) => {
                                  const kinds = stanzas.map((x) => x.kind);
                                  kinds[k] = e.target.value as SongKind;
                                  setItem(i, { kinds });
                                }}
                              >
                                {SONG_KIND_KEYS.map((sk) => (
                                  <option key={sk} value={sk}>
                                    {SONG_KINDS[sk]}
                                  </option>
                                ))}
                              </select>
                              <strong className="mono">{st.section}</strong>
                              <span className="muted">{st.lines[0]}</span>
                            </div>
                          ))}
                          {it.kinds && (
                            <button onClick={() => setItem(i, { kinds: null })}>자동 판정으로 되돌리기</button>
                          )}
                        </div>
                      </div>
                    )}
                    {preview.service && (
                      <div className="conti-cues">
                        {preview.service.acts[i]?.cues.map((c, k) => (
                          <span key={k} className="conti-cue" title={c.note}>
                            {c.section ? <b>{c.section}</b> : null} CAM{c.camera} {c.shotSize}
                            {c.atemAction === 'auto' ? ' ⤳' : ''}
                          </span>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
            {preview.error && <p className="badge conti-msg error">⚠️ {preview.error}</p>}
          </section>
        )}

        <section className="conti-card">
          <div className="row">
            <h2 style={{ margin: 0 }}>3. 카메라 규칙</h2>
            <div className="spacer" />
            <button onClick={() => setShowRules(!showRules)}>{showRules ? '접기' : '펼치기'}</button>
          </div>
          <p className="muted" style={{ margin: '6px 0 0' }}>
            섹션 종류마다 카메라·샷을 정합니다. 여러 개를 넣으면 같은 종류가 나올 때마다 차례로 씁니다 (1절 → 첫째, 2절 → 둘째). 지금 값은 임시 기본값입니다.
          </p>
          {showRules && (
            <>
              <div className="row" style={{ gap: 14, margin: '10px 0' }}>
                <label>
                  <input
                    type="checkbox"
                    checked={rules.addIntro}
                    onChange={(e) => {
                      setRules((r) => ({ ...r, addIntro: e.target.checked }));
                      setRulesDirty(true);
                    }}
                  />{' '}
                  곡마다 전주 큐 넣기
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={rules.addOutro}
                    onChange={(e) => {
                      setRules((r) => ({ ...r, addOutro: e.target.checked }));
                      setRulesDirty(true);
                    }}
                  />{' '}
                  곡마다 엔딩 큐 넣기
                </label>
              </div>
              <table className="conti-rules">
                <tbody>
                  {(Object.keys(CONTI_KIND_LABELS) as ContiKind[]).map((kind) => (
                    <tr key={kind}>
                      <th>{CONTI_KIND_LABELS[kind]}</th>
                      <td>
                        {rules.shots[kind].map((r, j) => (
                          <span key={j} className="conti-shot">
                            <select value={r.camera} onChange={(e) => setShots(kind, patch(rules.shots[kind], j, { camera: Number(e.target.value) }))}>
                              {CAMS.map((n) => (
                                <option key={n} value={n}>
                                  CAM{n}
                                </option>
                              ))}
                            </select>
                            <select value={r.shotSize} onChange={(e) => setShots(kind, patch(rules.shots[kind], j, { shotSize: e.target.value as ShotSize }))}>
                              {SHOT_SIZES.map((sz) => (
                                <option key={sz} value={sz}>
                                  {sz}
                                </option>
                              ))}
                            </select>
                            <select
                              value={r.atemAction}
                              onChange={(e) => setShots(kind, patch(rules.shots[kind], j, { atemAction: e.target.value as 'cut' | 'auto' }))}
                            >
                              <option value="cut">CUT</option>
                              <option value="auto">AUTO</option>
                            </select>
                            {rules.shots[kind].length > 1 && (
                              <button title="빼기" onClick={() => setShots(kind, rules.shots[kind].filter((_, x) => x !== j))}>
                                ✕
                              </button>
                            )}
                          </span>
                        ))}
                        {rules.shots[kind].length < 8 && (
                          <button onClick={() => setShots(kind, [...rules.shots[kind], { ...rules.shots[kind].at(-1)! }])}>+</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="row" style={{ gap: 8, marginTop: 10 }}>
                <button className="primary" onClick={saveRules} disabled={!rulesDirty}>
                  규칙 저장
                </button>
                <button onClick={resetRules}>기본값으로</button>
                {rulesDirty && <span className="badge" style={{ borderColor: 'var(--hold)' }}>저장 안 됨 (미리보기에는 반영됨)</span>}
              </div>
            </>
          )}
        </section>
      </main>
    </>
  );
}

function swap<T>(arr: T[], a: number, b: number): T[] {
  const out = [...arr];
  [out[a], out[b]] = [out[b], out[a]];
  return out;
}
function patch(list: ShotRule[], i: number, p: Partial<ShotRule>): ShotRule[] {
  return list.map((r, j) => (j === i ? { ...r, ...p } : r));
}
