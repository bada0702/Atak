import { useEffect, useMemo, useState } from 'react';
import { api } from '../core/api';
import { useTac } from '../core/tactical';
import StatusBar from '../ui/StatusBar';
import { clock, dayKey, fmtDur, fmtKm, groupTrail, hourKey, trailStats, type TrailPt } from '../core/trail';

/**
 * 경로추적: 내 지난 이동궤적을 달력으로 고른 일자·기간별로 지도에 그리고 이동거리·시간을 계산한다.
 *  - 일자: 날짜를 누르면 그날 궤적 + 시간대별 표. 시간대를 누르면 그 시간만 지도에 그린다.
 *  - 기간: 시작일·종료일을 차례로 누른다. 일자별 표의 날짜를 누르면 그날로 들어간다.
 * 서버(게이트웨이 DB)는 기본 30일을 보관한다. 통신이 끊기면 단말에 남은 최근 24시간만 볼 수 있다.
 */
type Range = { from: number; to: number }; // 현지 자정 기준 날짜(ms), to 포함

const DAY = 86400_000;
const WEEK = ['일', '월', '화', '수', '목', '금', '토'];
const addDays = (d: number, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x.getTime(); };
const monthOf = (t: number) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); };
const md = (t: number) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; };
const mdw = (t: number) => `${md(t)}(${WEEK[new Date(t).getDay()]})`;

/** 서버 기록과 단말 기록을 시각 순으로 합친다 (같은 시각은 하나로) */
function merge(server: TrailPt[], local: TrailPt[], since: number, until: number): TrailPt[] {
  const byT = new Map<number, TrailPt>();
  for (const p of [...server, ...local]) if (p.t >= since && p.t < until) byT.set(p.t, p);
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

function useTrailRange(token: string, local: TrailPt[], since: number, until: number) {
  const [server, setServer] = useState<TrailPt[] | null>(null);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let alive = true;
    setServer(null);
    api<TrailPt[]>(token, `/api/me/trail?since=${since}&until=${until}`)
      .then(r => { if (alive) { setServer(Array.isArray(r) ? r : []); setOffline(false); } })
      .catch(() => { if (alive) { setServer([]); setOffline(true); } });
    return () => { alive = false; };
  }, [token, since, until]);
  const pts = useMemo(() => (server ? merge(server, local, since, until) : null), [server, local, since, until]);
  return { pts, offline };
}

export default function TrackHistory({ localMe, onShow, onClose }: {
  localMe: TrailPt[];
  onShow(pts: TrailPt[] | null): void;
  onClose(): void;
}) {
  const tac = useTac();
  const today = dayKey(Date.now());
  const [mode, setMode] = useState<'day' | 'range'>('day');
  const [range, setRange] = useState<Range>({ from: today, to: today });
  const [pending, setPending] = useState<number | null>(null); // 기간 모드: 시작일만 고른 상태
  const [month, setMonth] = useState(() => monthOf(today));
  const [hour, setHour] = useState<number | null>(null);

  // 달력에 기록 있는 날 표시용 (보이는 달 전체)
  const nextMonth = useMemo(() => { const d = new Date(month); return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime(); }, [month]);
  const monthData = useTrailRange(tac.session.token, localMe, month, nextMonth);
  const marked = useMemo(() => new Set((monthData.pts || []).map(p => dayKey(p.t))), [monthData.pts]);

  const sel = useTrailRange(tac.session.token, localMe, range.from, addDays(range.to, 1));
  const single = range.from === range.to;
  const groups = useMemo(() => (sel.pts ? groupTrail(sel.pts, single ? hourKey : dayKey) : []), [sel.pts, single]);
  const shown = useMemo(() => {
    if (!sel.pts) return null;
    if (single && hour !== null) return groups.find(g => g.key === hour)?.pts ?? [];
    return sel.pts;
  }, [sel.pts, single, hour, groups]);
  const stats = useMemo(() => trailStats(shown || []), [shown]);

  // 고른 궤적을 지도에 그린다. 패널을 닫으면 지운다
  useEffect(() => { onShow(shown); }, [shown]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onShow(null), []); // eslint-disable-line react-hooks/exhaustive-deps

  const selectDay = (d: number) => { setMode('day'); setPending(null); setHour(null); setRange({ from: d, to: d }); };
  const pick = (d: number) => {
    setHour(null);
    if (mode === 'day') return setRange({ from: d, to: d });
    if (pending === null) { setPending(d); setRange({ from: d, to: d }); return; }
    setRange(pending <= d ? { from: pending, to: d } : { from: d, to: pending });
    setPending(null);
  };
  const lastDays = (n: number) => {
    setMode('range'); setPending(null); setHour(null);
    setRange({ from: addDays(today, 1 - n), to: today });
    setMonth(monthOf(today));
  };
  const shiftMonth = (n: number) => setMonth(m => { const d = new Date(m); return new Date(d.getFullYear(), d.getMonth() + n, 1).getTime(); });

  // 달력 칸: 첫 주 앞 빈칸 + 그 달 날짜
  const cells = useMemo(() => {
    const n = Math.round((nextMonth - month) / DAY);
    return [...Array(new Date(month).getDay()).fill(null), ...Array.from({ length: n }, (_, i) => addDays(month, i))] as (number | null)[];
  }, [month, nextMonth]);

  const title = single ? mdw(range.from) : `${mdw(range.from)} – ${mdw(range.to)}`;
  const maxKm = Math.max(0.001, ...groups.map(g => g.stats.km));

  return (
    <>
    {/* 상단 상태 막대: 경로추적 화면에서도 상황도와 같은 자리에 둔다 */}
    <div className="screen map-screen track-screen"><div className="map-hud"><StatusBar className="sb-map" /></div></div>
    <div className="guide-bar nav-panel lg track-panel">
      <div className="nav-head">
        <b className="nav-title">경로추적 · 내 이동궤적</b>
        <button type="button" className="btn btn-sm" onClick={onClose}>닫기</button>
      </div>

      <div className="nav-modes track-modes" role="radiogroup">
        <button type="button" role="radio" aria-checked={mode === 'day'} className={mode === 'day' ? 'on' : ''}
          onClick={() => selectDay(range.to)}><span>일자별</span></button>
        <button type="button" role="radio" aria-checked={mode === 'range'} className={mode === 'range' ? 'on' : ''}
          onClick={() => { setMode('range'); setPending(null); }}><span>기간</span></button>
      </div>
      <div className="track-presets">
        <button type="button" onClick={() => { selectDay(today); setMonth(monthOf(today)); }}>오늘</button>
        <button type="button" onClick={() => { selectDay(addDays(today, -1)); setMonth(monthOf(addDays(today, -1))); }}>어제</button>
        <button type="button" onClick={() => lastDays(7)}>최근 7일</button>
        <button type="button" onClick={() => lastDays(30)}>최근 30일</button>
      </div>

      <div className="track-cal">
        <div className="track-cal-head">
          <button type="button" aria-label="이전 달" onClick={() => shiftMonth(-1)}>‹</button>
          <b>{new Date(month).getFullYear()}년 {new Date(month).getMonth() + 1}월</b>
          <button type="button" aria-label="다음 달" disabled={nextMonth > today} onClick={() => shiftMonth(1)}>›</button>
        </div>
        <div className="track-cal-grid">
          {WEEK.map(w => <span key={w} className="track-cal-wd">{w}</span>)}
          {cells.map((d, i) => d === null ? <span key={`e${i}`} /> : (
            <button key={d} type="button" disabled={d > today} onClick={() => pick(d)}
              className={[
                d >= range.from && d <= range.to ? 'in' : '',
                d === range.from || d === range.to ? 'edge' : '',
                d === today ? 'today' : '',
                marked.has(d) ? 'has' : '',
              ].join(' ')}>
              {new Date(d).getDate()}
            </button>
          ))}
        </div>
        {mode === 'range' && <small className="nav-note">{pending === null ? '시작일과 종료일을 차례로 누르세요' : `${md(pending)}부터 — 종료일을 누르세요`}</small>}
      </div>

      <div className="track-sum">
        <div className="track-sum-title">
          <b>{title}{single && hour !== null ? ` · ${String(hour).padStart(2, '0')}시` : ''}</b>
          {sel.offline && <small className="warn">통신 두절 · 단말 기록(최근 24시간)만 표시</small>}
        </div>
        {!shown ? <span className="muted">불러오는 중…</span> : shown.length < 2 ? <span className="muted">이 기간에는 기록된 이동궤적이 없습니다</span> : (
          <div className="track-stats">
            <div><small>이동거리</small><b>{fmtKm(stats.km)}</b></div>
            <div><small>이동시간</small><b>{fmtDur(stats.movingMs)}</b></div>
            <div><small>평균속도</small><b>{stats.movingMs > 0 ? `${(stats.km / (stats.movingMs / 3600_000)).toFixed(1)}km/h` : '-'}</b></div>
            <div><small>{single ? '기록 시각' : '기록 기간'}</small><b>{single ? `${clock(shown[0].t)}–${clock(shown[shown.length - 1].t)}` : fmtDur(stats.spanMs)}</b></div>
          </div>
        )}
        <small className="nav-note">이동시간: 10분 넘게 멈춘(기록이 끊긴) 구간은 뺀 시간</small>
      </div>

      {groups.length > 0 && (
        <ul className="track-groups">
          {single && hour !== null && (
            <li><button type="button" onClick={() => setHour(null)}><span>하루 전체 보기</span></button></li>
          )}
          {groups.map(g => (
            <li key={g.key}>
              <button type="button" className={single && hour === g.key ? 'on' : ''}
                onClick={() => (single ? setHour(hour === g.key ? null : g.key) : selectDay(g.key))}>
                <span>{single ? `${String(g.key).padStart(2, '0')}시` : mdw(g.key)}</span>
                <i className="track-bar"><i style={{ width: `${(g.stats.km / maxKm) * 100}%` }} /></i>
                <small>{fmtKm(g.stats.km)} · {fmtDur(g.stats.movingMs)}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
    </>
  );
}
