import { useEffect, useMemo, useState } from 'react';
import { api } from '../core/api';
import { useTac } from '../core/tactical';
import StatusBar from '../ui/StatusBar';
import type { Fix } from '../geo';
import { clock, dayKey, fmtDur, fmtKm, groupTrail, hourKey, trailStats, type TrailPt } from '../core/trail';

/**
 * 경로추적: 내 지난 이동궤적을 달력으로 고른 일자·기간별로 지도에 그리고 이동거리·시간을 계산한다.
 *  - 일자: 날짜를 누르면 그날 궤적 + 시간대별 표. 시간대를 누르면 그 시간만 지도에 그린다.
 *  - 기간: 시작일·종료일을 차례로 누른다. 일자별 표의 날짜를 누르면 그날로 들어간다.
 * 서버(게이트웨이 DB)는 기본 30일을 보관한다. 통신이 끊기면 단말에 남은 최근 24시간만 볼 수 있다.
 * 관리자는 대상을 골라 대원의 경로도 본다 (관리자 웹 바탕도 이 화면). 점마다 시각·위경도·고도·SOG·COG 표가 있다.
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

/** who: 관리자가 고른 대원 id (없으면 나 — 단말 기록과 합친다) */
function useTrailRange(token: string, local: TrailPt[], since: number, until: number, who: string | null) {
  const [server, setServer] = useState<TrailPt[] | null>(null);
  const [offline, setOffline] = useState(false);
  if (who) local = NONE;
  useEffect(() => {
    let alive = true;
    setServer(null);
    api<TrailPt[]>(token, `${who ? `/api/admin/users/${encodeURIComponent(who)}/trail` : '/api/me/trail'}?since=${since}&until=${until}`)
      .then(r => { if (alive) { setServer(Array.isArray(r) ? r : []); setOffline(false); } })
      .catch(() => { if (alive) { setServer([]); setOffline(true); } });
    return () => { alive = false; };
  }, [token, since, until, who]);
  const pts = useMemo(() => (server ? merge(server, local, since, until) : null), [server, local, since, until]);
  return { pts, offline };
}

const NONE: TrailPt[] = [];
const POINT_ROWS = 300; // 표는 최근 점부터 이만큼만 (많으면 화면이 무거워진다)
const pad2 = (n: number) => String(n).padStart(2, '0');
/** Ltm: 단말 현지 시각 (게이트웨이 수신 시각) */
const ltm = (t: number, withDay: boolean) => {
  const d = new Date(t);
  return `${withDay ? `${d.getMonth() + 1}/${d.getDate()} ` : ''}${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};
const num = (v: number | null | undefined, digits: number, unit = '') => (v == null ? '-' : `${v.toFixed(digits)}${unit}`);

/** 궤적 점 표: Ltm · Lati · Longi · alt · sog(km/h) · cog — 최근 점이 위 */
function TrailTable({ pts, withDay }: { pts: TrailPt[]; withDay: boolean }) {
  const rows = pts.slice(-POINT_ROWS).reverse();
  return (
    <div className="track-points">
      <table>
        <thead><tr><th>Ltm</th><th>Lati</th><th>Longi</th><th>alt(m)</th><th>sog(km/h)</th><th>cog(°)</th></tr></thead>
        <tbody>
          {rows.map(p => (
            <tr key={p.t}>
              <td>{ltm(p.t, withDay)}</td><td>{p.lat.toFixed(6)}</td><td>{p.lon.toFixed(6)}</td>
              <td>{num(p.alt, 1)}</td><td>{num(p.sog == null ? null : p.sog * 3.6, 1)}</td><td>{p.cog == null ? '-' : String(Math.round(p.cog)).padStart(3, '0')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {pts.length > POINT_ROWS && <small className="nav-note">최근 {POINT_ROWS}점만 표시 (전체 {pts.length}점)</small>}
    </div>
  );
}

/** 내 위치 실시간 값과 서버 보고 상태 (GPS 가 새 위치를 줄 때마다 바뀐다) */
export interface LiveMe { fix: Fix | null; sharing: boolean; lastSent: number | null; intervalMs: number; onShare(on: boolean): void }

function LiveCard({ live }: { live: LiveMe }) {
  const f = live.fix;
  return (
    <div className="track-live">
      <div className="track-sum-title">
        <b>내 위치 (실시간)</b>
        <label className="track-share"><input type="checkbox" checked={live.sharing} onChange={e => live.onShare(e.target.checked)} /> 서버 보고</label>
      </div>
      {!f ? <span className="muted">GPS 위치를 잡는 중…</span> : (
        <div className="track-live-grid">
          <div><small>Lati</small><b>{f.lat.toFixed(6)}</b></div>
          <div><small>Longi</small><b>{f.lon.toFixed(6)}</b></div>
          <div><small>alt</small><b>{num(f.alt, 1, 'm')}</b></div>
          <div><small>sog</small><b>{num(f.speed == null ? null : f.speed * 3.6, 1, 'km/h')}</b></div>
          <div><small>cog</small><b>{f.heading == null ? '-' : `${String(Math.round(f.heading) % 360).padStart(3, '0')}°`}</b></div>
          <div><small>Ltm</small><b>{ltm(f.time, false)}</b></div>
        </div>
      )}
      <small className="nav-note">
        {live.sharing
          ? `${live.intervalMs / 1000}초마다 서버에 보냄 · 마지막 전송 ${live.lastSent ? ltm(live.lastSent, false) : '아직 없음'}`
          : '서버 보고 꺼짐 — 위치를 보내지 않습니다'}
      </small>
    </div>
  );
}

export default function TrackHistory({ localMe, live, onShow, onClose }: {
  localMe: TrailPt[];
  live: LiveMe;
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
  const isAdmin = tac.session.user.role === 'admin';
  const [who, setWho] = useState<string | null>(null); // 관리자: 경로를 볼 대원 (null = 나)
  const people = useMemo(() => Object.values(tac.positions)
    .filter(p => p.user_id !== tac.session.user.id)
    .sort((a, b) => (a.callsign || a.display_name).localeCompare(b.callsign || b.display_name, 'ko')), [tac.positions, tac.session.user.id]);
  const whoName = who ? (tac.positions[who]?.callsign || tac.positions[who]?.display_name || who) : null;

  // 달력에 기록 있는 날 표시용 (보이는 달 전체)
  const nextMonth = useMemo(() => { const d = new Date(month); return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime(); }, [month]);
  const monthData = useTrailRange(tac.session.token, localMe, month, nextMonth, who);
  const marked = useMemo(() => new Set((monthData.pts || []).map(p => dayKey(p.t))), [monthData.pts]);

  const sel = useTrailRange(tac.session.token, localMe, range.from, addDays(range.to, 1), who);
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
        <b className="nav-title">경로추적 · {whoName ? `${whoName} 이동궤적` : '내 이동궤적'}</b>
        <button type="button" className="btn btn-sm" onClick={onClose}>닫기</button>
      </div>
      {!who && <LiveCard live={live} />}
      {isAdmin && (
        <label className="track-who">
          <small>대상</small>
          <select value={who ?? ''} onChange={e => { setWho(e.target.value || null); setHour(null); }}>
            <option value="">나</option>
            {people.map(p => <option key={p.user_id} value={p.user_id}>{p.callsign || p.display_name}{p.callsign ? ` (${p.display_name})` : ''}</option>)}
          </select>
        </label>
      )}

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
          {sel.offline && <small className="warn">{who ? '통신 두절 · 대원 경로를 불러오지 못했습니다' : '통신 두절 · 단말 기록(최근 24시간)만 표시'}</small>}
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

      {shown && shown.length > 0 && <TrailTable pts={shown} withDay={!single} />}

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
