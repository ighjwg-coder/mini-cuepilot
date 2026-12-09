// 카메라 배치도: 무대 도면 위에 CAM1~8 을 끌어다 놓고 방향·화각을 정한다.
// 나중에 AI 콘티(리허설 분석)가 이 배치도로 "어느 카메라가 어느 구역을 잡을 수 있는지" 판단한다.
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  emptyPlot,
  LENS_KEYS,
  LENSES,
  MAX_IMAGE_DATA_URL,
  PLOT_WIDTH,
  ZONE_KINDS,
  type Lens,
  type PlotCamera,
  type StagePlot,
  type StagePlotSummary,
  type StageZone,
  type ZoneKind,
} from '@shared/stagePlot';
import { MAX_CAMERA } from '@shared/types';
import { TopBar } from '../components/TopBar';
import { api } from '../lib/api';
import './stageplot.css';

type Draft = Omit<StagePlot, 'id' | 'updatedAt'>;
type Selection = { type: 'cam'; camera: number } | { type: 'zone'; id: string } | null;
type Drag =
  | { kind: 'cam-move'; camera: number; dx: number; dy: number }
  | { kind: 'cam-rotate'; camera: number }
  | { kind: 'zone-move'; id: string; dx: number; dy: number }
  | { kind: 'zone-resize'; id: string };

const CAM_COLORS = ['#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#a855f7', '#ec4899', '#14b8a6', '#eab308'];
const ZONE_FILL: Record<ZoneKind, string> = {
  stage: 'rgba(148,163,184,0.10)',
  screen: 'rgba(59,130,246,0.55)',
  pulpit: 'rgba(245,158,11,0.45)',
  choir: 'rgba(168,85,247,0.30)',
  custom: 'rgba(34,197,94,0.25)',
};
const WEDGE_RADIUS = 320;
const ROTATE_HANDLE = 46;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const camColor = (n: number) => CAM_COLORS[(n - 1) % CAM_COLORS.length];

function wedgePath(fov: number) {
  const half = ((fov / 2) * Math.PI) / 180;
  const x = WEDGE_RADIUS * Math.sin(half);
  const y = -WEDGE_RADIUS * Math.cos(half);
  return `M0 0 L${-x} ${y} A${WEDGE_RADIUS} ${WEDGE_RADIUS} 0 0 1 ${x} ${y} Z`;
}

/** 도면 그림을 줄여서 JPEG data URL 로 (요청 한도 안에 들어가게) */
async function shrinkImage(file: File): Promise<{ dataUrl: string; height: number }> {
  const bitmap = await createImageBitmap(file);
  for (const [maxW, quality] of [
    [1600, 0.85],
    [1200, 0.75],
    [900, 0.65],
  ] as const) {
    const w = Math.min(maxW, bitmap.width);
    const h = Math.round((bitmap.height * w) / bitmap.width);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    if (dataUrl.length <= MAX_IMAGE_DATA_URL) {
      return { dataUrl, height: clamp(Math.round((PLOT_WIDTH * bitmap.height) / bitmap.width), 200, 2000) };
    }
  }
  throw new Error('도면 그림이 너무 큽니다. 더 작은 그림으로 올려 주세요');
}

export function StagePlotPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [list, setList] = useState<StagePlotSummary[]>([]);
  const [draft, setDraft] = useState<Draft>(() => emptyPlot('새 배치도'));
  const [dirty, setDirty] = useState(false);
  const [selection, setSelection] = useState<Selection>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const refreshList = useCallback(() => {
    api.listStagePlots().then(setList).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(refreshList, [refreshList]);

  // 주소의 id 가 바뀌면 그 배치도를 불러옴 (없으면 새 배치도)
  useEffect(() => {
    setSelection(null);
    setDirty(false);
    if (!id) {
      setDraft(emptyPlot('새 배치도'));
      return;
    }
    api
      .getStagePlot(id)
      .then(({ id: _id, updatedAt: _u, ...rest }) => setDraft(rest))
      .catch((e: Error) => setError(e.message));
  }, [id]);

  // 저장 안 한 변경이 있으면 창 닫기 전에 확인
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const update = (fn: (d: Draft) => Draft) => {
    setDraft(fn);
    setDirty(true);
  };
  const updateCam = (n: number, patch: Partial<PlotCamera>) =>
    update((d) => ({ ...d, cameras: d.cameras.map((c) => (c.camera === n ? { ...c, ...patch } : c)) }));
  const updateZone = (zid: string, patch: Partial<StageZone>) =>
    update((d) => ({ ...d, zones: d.zones.map((z) => (z.id === zid ? { ...z, ...patch } : z)) }));

  const go = (target: string) => {
    if (dirty && !confirm('저장하지 않은 변경이 있습니다. 버리고 이동할까요?')) return;
    navigate(target);
  };

  const removeSelected = useCallback(() => {
    if (!selection) return;
    if (selection.type === 'cam') update((d) => ({ ...d, cameras: d.cameras.filter((c) => c.camera !== selection.camera) }));
    else update((d) => ({ ...d, zones: d.zones.filter((z) => z.id !== selection.id) }));
    setSelection(null);
  }, [selection]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'Delete' || e.key === 'Backspace') removeSelected();
      if (e.key === 'Escape') setSelection(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [removeSelected]);

  // ── 끌기 ──
  const toPlot = (e: { clientX: number; clientY: number }) => {
    const svg = svgRef.current!;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const p = pt.matrixTransform(svg.getScreenCTM()!.inverse());
    return { x: p.x, y: p.y };
  };
  const startDrag = (e: ReactPointerEvent, drag: Drag, select: Selection) => {
    e.stopPropagation();
    e.preventDefault();
    svgRef.current?.setPointerCapture(e.pointerId);
    dragRef.current = drag;
    setSelection(select);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const p = toPlot(e);
    const H = draft.height;
    if (drag.kind === 'cam-move') updateCam(drag.camera, { x: clamp(Math.round(p.x - drag.dx), 0, PLOT_WIDTH), y: clamp(Math.round(p.y - drag.dy), 0, H) });
    else if (drag.kind === 'cam-rotate') {
      const cam = draft.cameras.find((c) => c.camera === drag.camera);
      if (!cam) return;
      const deg = (Math.atan2(p.x - cam.x, -(p.y - cam.y)) * 180) / Math.PI;
      updateCam(drag.camera, { angle: (Math.round(deg) + 360) % 360 });
    } else if (drag.kind === 'zone-move') updateZone(drag.id, { x: Math.round(p.x - drag.dx), y: Math.round(p.y - drag.dy) });
    else {
      const z = draft.zones.find((zz) => zz.id === drag.id);
      if (z) updateZone(drag.id, { w: Math.max(10, Math.round(p.x - z.x)), h: Math.max(10, Math.round(p.y - z.y)) });
    }
  };
  const endDrag = () => {
    dragRef.current = null;
  };

  // ── 카메라·구역 추가 ──
  const addCamera = (n: number) => {
    const taken = draft.cameras.length;
    update((d) => ({
      ...d,
      cameras: [...d.cameras, { camera: n, x: 160 + ((n - 1) % 8) * 95, y: d.height - 70 - (taken % 2) * 30, angle: 0, lens: 'normal', note: '' }],
    }));
    setSelection({ type: 'cam', camera: n });
  };
  const addZone = (kind: ZoneKind) => {
    const zid = `${kind}-${Date.now().toString(36)}`;
    update((d) => ({ ...d, zones: [...d.zones, { id: zid, kind, label: ZONE_KINDS[kind], x: 420, y: 380, w: 160, h: 70 }] }));
    setSelection({ type: 'zone', id: zid });
  };

  const onPickImage = async (file: File | undefined) => {
    if (!file) return;
    try {
      const { dataUrl, height } = await shrinkImage(file);
      update((d) => ({ ...d, background: { kind: 'image', dataUrl }, height }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  // ── 저장·삭제 ──
  const save = async () => {
    setSaving(true);
    try {
      const saved = id ? await api.saveStagePlot(id, draft) : await api.createStagePlot(draft);
      setDirty(false);
      refreshList();
      if (!id) navigate(`/stageplot/${saved.id}`, { replace: true });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const remove = async () => {
    if (!id || !confirm(`"${draft.name}" 배치도를 지울까요?`)) return;
    try {
      await api.deleteStagePlot(id);
      setDirty(false);
      refreshList();
      navigate('/stageplot', { replace: true });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const selectedCam = selection?.type === 'cam' ? draft.cameras.find((c) => c.camera === selection.camera) : undefined;
  const selectedZone = selection?.type === 'zone' ? draft.zones.find((z) => z.id === selection.id) : undefined;
  const placed = new Set(draft.cameras.map((c) => c.camera));
  const H = draft.height;

  return (
    <>
      <TopBar>
        {dirty && <span className="badge" style={{ borderColor: 'var(--hold)' }}>저장 안 됨</span>}
        <button className="primary" onClick={save} disabled={saving}>
          {saving ? '저장 중…' : '저장'}
        </button>
      </TopBar>
      <main className="plot-page">
        <aside className="plot-side">
          {error && (
            <p className="badge plot-error" onClick={() => setError(null)}>
              ⚠️ {error}
            </p>
          )}

          <section>
            <h3>배치도</h3>
            <div className="plot-list">
              {list.map((p) => (
                <button key={p.id} className={p.id === id ? 'active' : ''} onClick={() => go(`/stageplot/${p.id}`)}>
                  {p.name} <small className="muted">· 카메라 {p.cameraCount}대</small>
                </button>
              ))}
              <button onClick={() => go('/stageplot')}>+ 새 배치도</button>
            </div>
            <label className="plot-field">
              이름
              <input value={draft.name} maxLength={40} onChange={(e) => update((d) => ({ ...d, name: e.target.value }))} />
            </label>
          </section>

          <section>
            <h3>도면</h3>
            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
              <button onClick={() => fileRef.current?.click()}>도면 그림 올리기</button>
              {draft.background.kind === 'image' && (
                <button onClick={() => update((d) => ({ ...d, background: { kind: 'preset' }, height: 700 }))}>그림 빼기</button>
              )}
              <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => onPickImage(e.target.files?.[0])} />
            </div>
            <p className="muted plot-hint">사진·스캔도 됩니다. 기본 구역(무대·스크린·강대상·성가대석)은 그림에 맞게 옮기거나 지우세요.</p>
          </section>

          <section>
            <h3>카메라</h3>
            <div className="plot-cams">
              {Array.from({ length: MAX_CAMERA }, (_, i) => i + 1).map((n) => (
                <button
                  key={n}
                  className={`plot-cam-chip ${placed.has(n) ? 'placed' : ''} ${selectedCam?.camera === n ? 'active' : ''}`}
                  style={{ borderColor: camColor(n) }}
                  onClick={() => (placed.has(n) ? setSelection({ type: 'cam', camera: n }) : addCamera(n))}
                  title={placed.has(n) ? '선택' : '도면에 놓기'}
                >
                  {placed.has(n) ? '' : '+'}CAM{n}
                </button>
              ))}
            </div>
            <p className="muted plot-hint">카메라를 끌어서 옮기고, 앞쪽 작은 동그라미를 끌어서 방향을 돌립니다.</p>

            {selectedCam && (
              <div className="plot-props">
                <strong style={{ color: camColor(selectedCam.camera) }}>CAM{selectedCam.camera}</strong>
                <div className="row" style={{ gap: 4 }}>
                  {LENS_KEYS.map((l: Lens) => (
                    <button key={l} className={selectedCam.lens === l ? 'primary' : ''} onClick={() => updateCam(selectedCam.camera, { lens: l })}>
                      {LENSES[l].label} {LENSES[l].fov}°
                    </button>
                  ))}
                </div>
                <label className="plot-field">
                  방향 (0° = 무대 쪽)
                  <input
                    type="number"
                    value={selectedCam.angle}
                    onChange={(e) => updateCam(selectedCam.camera, { angle: ((Math.round(Number(e.target.value) || 0) % 360) + 360) % 360 })}
                  />
                </label>
                <label className="plot-field">
                  메모 (예: 핸드헬드, 지미집, 고정)
                  <input value={selectedCam.note} maxLength={100} onChange={(e) => updateCam(selectedCam.camera, { note: e.target.value })} />
                </label>
                <button className="danger" onClick={removeSelected}>
                  배치도에서 빼기
                </button>
              </div>
            )}
          </section>

          <section>
            <h3>구역</h3>
            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
              {(['screen', 'pulpit', 'choir', 'custom'] as ZoneKind[]).map((k) => (
                <button key={k} onClick={() => addZone(k)}>
                  + {ZONE_KINDS[k]}
                </button>
              ))}
            </div>
            {selectedZone && (
              <div className="plot-props">
                <label className="plot-field">
                  구역 이름
                  <input value={selectedZone.label} maxLength={30} onChange={(e) => updateZone(selectedZone.id, { label: e.target.value })} />
                </label>
                <p className="muted plot-hint">가운데를 끌면 이동, 오른쪽 아래 네모를 끌면 크기 조절.</p>
                <button className="danger" onClick={removeSelected}>
                  구역 지우기
                </button>
              </div>
            )}
          </section>

          {id && (
            <section>
              <button className="danger" onClick={remove}>
                이 배치도 지우기
              </button>
            </section>
          )}
        </aside>

        <div className="plot-canvas">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${PLOT_WIDTH} ${H}`}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onPointerDown={() => setSelection(null)}
          >
            <rect x={0} y={0} width={PLOT_WIDTH} height={H} fill="#0f1318" />
            {draft.background.kind === 'image' ? (
              <image href={draft.background.dataUrl} x={0} y={0} width={PLOT_WIDTH} height={H} preserveAspectRatio="none" opacity={0.9} />
            ) : (
              <g className="plot-grid">
                {Array.from({ length: Math.floor(PLOT_WIDTH / 50) + 1 }, (_, i) => (
                  <line key={`v${i}`} x1={i * 50} y1={0} x2={i * 50} y2={H} />
                ))}
                {Array.from({ length: Math.floor(H / 50) + 1 }, (_, i) => (
                  <line key={`h${i}`} x1={0} y1={i * 50} x2={PLOT_WIDTH} y2={i * 50} />
                ))}
                <text x={PLOT_WIDTH / 2} y={H - 14} textAnchor="middle" className="plot-audience">
                  ↓ 회중석 쪽
                </text>
              </g>
            )}

            {draft.zones.map((z) => {
              const sel = selectedZone?.id === z.id;
              return (
                <g key={z.id}>
                  <rect
                    x={z.x}
                    y={z.y}
                    width={z.w}
                    height={z.h}
                    rx={6}
                    fill={ZONE_FILL[z.kind]}
                    stroke={sel ? '#fff' : 'rgba(255,255,255,0.35)'}
                    strokeWidth={sel ? 3 : 1.5}
                    strokeDasharray={z.kind === 'stage' ? '8 6' : undefined}
                    className="plot-zone"
                    onPointerDown={(e) => {
                      const p = toPlot(e);
                      startDrag(e, { kind: 'zone-move', id: z.id, dx: p.x - z.x, dy: p.y - z.y }, { type: 'zone', id: z.id });
                    }}
                  />
                  <text
                    x={z.kind === 'stage' ? z.x + 12 : z.x + z.w / 2}
                    y={z.kind === 'stage' ? z.y + z.h - 12 : z.y + z.h / 2 + 6}
                    textAnchor={z.kind === 'stage' ? 'start' : 'middle'}
                    className="plot-zone-label"
                  >
                    {z.label}
                  </text>
                  {sel && (
                    <rect
                      x={z.x + z.w - 9}
                      y={z.y + z.h - 9}
                      width={18}
                      height={18}
                      className="plot-handle"
                      onPointerDown={(e) => startDrag(e, { kind: 'zone-resize', id: z.id }, { type: 'zone', id: z.id })}
                    />
                  )}
                </g>
              );
            })}

            {draft.cameras.map((c) => {
              const color = camColor(c.camera);
              const sel = selectedCam?.camera === c.camera;
              return (
                <g key={c.camera}>
                  <g transform={`translate(${c.x} ${c.y}) rotate(${c.angle})`}>
                    <path d={wedgePath(LENSES[c.lens].fov)} fill={color} fillOpacity={sel ? 0.22 : 0.12} stroke={color} strokeOpacity={0.5} />
                    <rect
                      x={-20}
                      y={-13}
                      width={40}
                      height={30}
                      rx={6}
                      fill={color}
                      stroke={sel ? '#fff' : '#0b0d10'}
                      strokeWidth={sel ? 3 : 2}
                      className="plot-cam"
                      onPointerDown={(e) => {
                        const p = toPlot(e);
                        startDrag(e, { kind: 'cam-move', camera: c.camera, dx: p.x - c.x, dy: p.y - c.y }, { type: 'cam', camera: c.camera });
                      }}
                    />
                    <rect x={-8} y={-24} width={16} height={12} rx={2} fill={color} stroke="#0b0d10" strokeWidth={2} pointerEvents="none" />
                    <line x1={0} y1={-24} x2={0} y2={-ROTATE_HANDLE} stroke={color} strokeWidth={2} pointerEvents="none" />
                    <circle
                      cx={0}
                      cy={-ROTATE_HANDLE}
                      r={9}
                      fill="#0b0d10"
                      stroke={color}
                      strokeWidth={3}
                      className="plot-rotate"
                      onPointerDown={(e) => startDrag(e, { kind: 'cam-rotate', camera: c.camera }, { type: 'cam', camera: c.camera })}
                    />
                  </g>
                  <text x={c.x} y={c.y + 7} textAnchor="middle" className="plot-cam-label" pointerEvents="none">
                    {c.camera}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      </main>
    </>
  );
}
