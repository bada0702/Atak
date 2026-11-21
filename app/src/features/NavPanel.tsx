import { useEffect, useMemo, useRef, useState } from 'react';
import { bearingDeg, distanceNm, pad3 } from '../geo';
import { fmtM, type LngLat, type Mode, type Turn } from '../route/engine';
import { cumulative, progress, type RouteState } from '../route/useRoute';

/**
 * 유도·경로 안내 패널 (지도 아래). 직선 · 도보 · 차량 세 방식의 거리·시간을 비교하고,
 * 고른 방식의 다음 안내(회전·남은 거리)를 내비게이션처럼 보여 준다.
 * 경로에서 OFF_ROUTE_M 이상 벗어나면 다시 찾는다 (REROUTE_MIN_MS 간격).
 */
export type NavMode = 'line' | Mode;
const OFF_ROUTE_M = 60;
const REROUTE_MIN_MS = 20_000;

export const fmtT = (s: number) => {
  const m = Math.round(s / 60);
  return m < 1 ? '1분 이내' : m >= 60 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${m}분`;
};

export function TurnIcon({ turn }: { turn: Turn }) {
  const p = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  switch (turn) {
    case 'left': return <svg {...p}><path d="M15 20v-7a3 3 0 0 0-3-3H5" /><path d="M9 6l-4 4 4 4" /></svg>;
    case 'right': return <svg {...p}><path d="M9 20v-7a3 3 0 0 1 3-3h7" /><path d="M15 6l4 4-4 4" /></svg>;
    case 'slight-left': return <svg {...p}><path d="M14 20v-6L8 8" /><path d="M8 13V8h5" /></svg>;
    case 'slight-right': return <svg {...p}><path d="M10 20v-6l6-6" /><path d="M11 8h5v5" /></svg>;
    case 'uturn': return <svg {...p}><path d="M8 20V9a4 4 0 0 1 8 0v6" /><path d="M12 12l4 4 4-4" /></svg>;
    case 'arrive': return <svg {...p}><path d="M12 21s-6-5.3-6-10a6 6 0 0 1 12 0c0 4.7-6 10-6 10z" /><circle cx="12" cy="11" r="2" /></svg>;
    default: return <svg {...p}><path d="M12 20V5" /><path d="M7 10l5-5 5 5" /></svg>;
  }
}

export default function NavPanel({ label, to, from, speedKn, mode, onMode, route, onClose, onFit }: {
  label: string;
  to: LngLat;
  from: { lat: number; lon: number; label: string } | null;
  speedKn: number;
  mode: NavMode;
  onMode(m: NavMode): void;
  route: RouteState & { recompute(): void };
  onClose(): void;
  /** 경로 전체가 보이게 지도 맞추기 */
  onFit(pts: LngLat[]): void;
}) {
  const [open, setOpen] = useState(false);
  const res = route.res;
  const sel = mode === 'line' ? null : res?.routes[mode] ?? null;
  const cum = useMemo(() => (sel ? cumulative(sel.coords) : []), [sel]);
  const here: LngLat | null = from ? [from.lon, from.lat] : null;
  const prog = sel && here ? progress(sel, cum, here) : null;

  // 경로 이탈 → 다시 찾기
  const lastReroute = useRef(0);
  useEffect(() => {
    if (!prog || route.loading || prog.off < OFF_ROUTE_M) return;
    if (Date.now() - lastReroute.current < REROUTE_MIN_MS) return;
    lastReroute.current = Date.now();
    route.recompute();
  }, [prog?.off, route.loading]); // eslint-disable-line react-hooks/exhaustive-deps

  // 방식을 고르거나 새 경로가 오면 지도를 경로에 맞춘다
  const fitKey = sel ? `${mode}:${sel.coords.length}:${sel.dist}` : '';
  useEffect(() => {
    if (sel) onFit([sel.start, ...sel.coords.filter((_, i) => i % 10 === 0), sel.end]);
  }, [fitKey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!from) {
    return (
      <div className="guide-bar nav-panel lg">
        <div className="gb-main"><b>{label}</b><span className="muted">기준 위치(GPS·자함)가 없어 거리를 계산할 수 없습니다</span></div>
        <button type="button" className="btn" onClick={onClose}>해제</button>
      </div>
    );
  }

  const brg = bearingDeg(from.lat, from.lon, to[1], to[0]);
  const dNm = distanceNm(from.lat, from.lon, to[1], to[0]);
  const lineEta = speedKn > 0.5 ? (dNm / speedKn) * 3600 : null;
  const chip = (m: Mode) => {
    const r = res?.routes[m];
    if (r) return `${fmtM(r.dist + r.offStart + r.offEnd)} · ${fmtT(r.time)}`;
    if (route.loading) return '계산 중…';
    return res?.errors[m] ? '경로 없음' : '-';
  };

  return (
    <div className="guide-bar nav-panel lg">
      <div className="nav-head">
        <b className="nav-title">{label}</b>
        <button type="button" className="btn btn-sm" onClick={onClose}>해제</button>
      </div>
      <div className="nav-modes" role="radiogroup">
        <button type="button" role="radio" aria-checked={mode === 'line'} className={mode === 'line' ? 'on' : ''} onClick={() => onMode('line')}>
          <span>직선</span><small>{dNm * 1852 < 1000 ? `${Math.round(dNm * 1852)}m` : `${(dNm * 1.852).toFixed(1)}km`} · {pad3(brg)}°</small>
        </button>
        <button type="button" role="radio" aria-checked={mode === 'walk'} className={mode === 'walk' ? 'on walk' : ''} onClick={() => onMode('walk')}>
          <span>도보</span><small>{chip('walk')}</small>
        </button>
        <button type="button" role="radio" aria-checked={mode === 'drive'} className={mode === 'drive' ? 'on drive' : ''} onClick={() => onMode('drive')}>
          <span>차량</span><small>{chip('drive')}</small>
        </button>
      </div>

      {mode === 'line' && (
        <div className="nav-line">
          <div className="gb-dial" style={{ ['--brg' as string]: `${brg}deg` }} aria-hidden><i /></div>
          <span className="mono">{pad3(brg)}° · {dNm < 1 ? `${Math.round(dNm * 1852)}m` : `${dNm.toFixed(2)}NM (${(dNm * 1.852).toFixed(1)}km)`}
            {lineEta != null ? ` · 약 ${fmtT(lineEta)}` : ''}</span>
          <span className="muted small">{from.label} 기준 직선{lineEta == null ? ' · 정지 중' : ''}</span>
        </div>
      )}

      {mode !== 'line' && !sel && (
        <div className="nav-line">
          <span className={route.loading ? 'muted' : 'warn'}>
            {route.loading ? '도로 경로를 찾는 중…' : res?.errors[mode] || route.error || '경로를 찾지 못했습니다'}
          </span>
          {!route.loading && <button type="button" className="btn btn-sm" onClick={route.recompute}>다시 찾기</button>}
        </div>
      )}

      {sel && prog && (
        <>
          <div className={`nav-next ${prog.off >= OFF_ROUTE_M ? 'off' : ''}`}>
            <i className="nav-turn"><TurnIcon turn={prog.next?.turn ?? 'straight'} /></i>
            <div className="nav-next-main">
              <b>{prog.toNext >= 10 ? fmtM(prog.toNext) : '곧'}</b>
              <span>{prog.next?.text}</span>
              {prog.along < 15 && sel.steps[0]?.turn === 'depart' && sel.steps[0] !== prog.next && <small className="muted">{sel.steps[0].text}</small>}
            </div>
            <div className="nav-remain">
              <b>{fmtM(prog.remaining)}</b>
              <small>{fmtT(prog.eta)} 남음</small>
            </div>
          </div>
          {prog.off >= OFF_ROUTE_M && (
            <div className="nav-warn">
              경로에서 {fmtM(prog.off)} 벗어남 {route.loading ? '· 다시 찾는 중…' : ''}
              {!route.loading && <button type="button" className="btn btn-sm" onClick={route.recompute}>다시 찾기</button>}
            </div>
          )}
          {sel.offStart > 30 && prog.along < 5 && <div className="nav-note">출발점에서 도로까지 직선 {fmtM(sel.offStart)}</div>}
          {res && res.zoom < 14 && <div className="nav-note">먼 거리라 간략 지도(단계 {res.zoom})로 계산 — 골목·보행로 일부 빠짐</div>}
          {res && res.missing > 0 && <div className="nav-note warn">지도 없는 구간 {res.missing}칸 — 오프라인 지도를 받아 두면 정확해집니다</div>}
          <button type="button" className="nav-toggle" onClick={() => setOpen(o => !o)}>{open ? '안내 접기' : `전체 안내 ${sel.steps.length}개`}</button>
          {open && (
            <ol className="nav-steps">
              {sel.steps.map((s, i) => (
                <li key={i} className={s.from + 5 < prog.along && s.turn !== 'arrive' ? 'done' : ''}>
                  <i><TurnIcon turn={s.turn} /></i>
                  <span>{s.text}</span>
                  <small>{s.turn === 'arrive' ? '' : fmtM(s.dist)}</small>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </div>
  );
}
