import { useEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { bearingDeg, distanceNm, pad3, type Fix } from '../geo';
import { apolloTwin, isOwnShip, STATUS, statusOf, targetLabel, type Position, type SharedObject, type Target, type UavSortie } from '../types';
import { staleSvg, unitSvg } from '../map/marks';
import { staleness, STALE_KO } from '../core/tactical';
import { svgUri, targetSvg } from '../map/ntds';

const SYM_PX = 64; // 지도와 같은 부호를 HUD 크기로 (CSS 로 줄여 그린다)

/**
 * 전술 HUD (apollo HUD 이식): 후면 카메라 시야 위에 드론이 찾은 표적(접촉 보고)과 드론을 방위·거리에 맞춰 겹친다.
 * - 내 방위: 폰 나침반 (apollo hud.js 와 같은 계산: 후면 카메라 = 시야 방향) → GPS 진행 방위 → 미상.
 *   나침반이 틀어졌거나 없는 단말(PC)은 화면을 좌우로 끌어 맞춘다 (보정값).
 * - 3D 아바타 대신 표적 부호 마커: 드론 시뮬레이션에는 관절·영상 데이터가 없다.
 * - 화각 밖 대상은 좌우 가장자리 화살표로 알린다.
 */
const FOV = 60;          // 가로 화각(°) — 폰 후면 기본 카메라 가정
const RANGE_M = 10000;   // 이 거리 안의 대상만 표시
const D2R = Math.PI / 180;
const norm180 = (a: number) => ((((a + 180) % 360) + 360) % 360) - 180;
const fmtDist = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)}km` : `${Math.round(m)}m`);

type Ori = DeviceOrientationEvent & { webkitCompassHeading?: number };
type OriCtor = { requestPermission?: () => Promise<'granted' | 'denied'> };

/** iOS 13+ 는 방위 센서 권한이 필요하고, 사용자가 누른 그 순간(같은 호출 흐름)에만 요청할 수 있다.
 *  iOS Safari 는 버튼이 아닌 곳을 누르면 window 로 click 을 보내지 않으므로 버튼·다이얼 누름에서 직접 부른다.
 *  requestPermission 은 DeviceOrientationEvent 에 붙여 불러야 한다 (떼어 부르면 Illegal invocation). */
export const needsCompassPermission = () =>
  typeof window !== 'undefined' && 'DeviceOrientationEvent' in window
  && typeof (DeviceOrientationEvent as unknown as OriCtor).requestPermission === 'function';
export function askCompass(): Promise<string> {
  if (!needsCompassPermission()) return Promise.resolve('granted');
  return (DeviceOrientationEvent as unknown as Required<OriCtor>).requestPermission().catch(() => 'denied' as const);
}

/** 기기 나침반 방위(°). 2초 넘게 안 오면 null. on=false 면 센서를 듣지 않는다 */
export function useCompass(enabled = true): number | null {
  const [h, setH] = useState<{ v: number; at: number } | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!enabled) { setH(null); return; }
    let iosPrev: number | null = null;
    const screenAngle = () => screen.orientation?.angle ?? 0;
    const on = (ev: Event) => {
      const e = ev as Ori;
      let v: number | null = null;
      if (typeof e.webkitCompassHeading === 'number') {
        // iOS: 세로로 든 폰 위쪽 기준 → 화면 회전각 보정. 거의 수직이면 180° 뒤집히는 값을 직전 값 기준으로 되돌린다
        v = (e.webkitCompassHeading + screenAngle() + 360) % 360;
        const nearVertical = Math.abs(e.beta || 0) >= 80;
        if (iosPrev != null && nearVertical && Math.abs(norm180(v - iosPrev)) > 135) v = (v + 180) % 360;
        if (iosPrev != null || !nearVertical) iosPrev = v;
      } else if (e.absolute && e.alpha != null) {
        // Android: 진북 기준(absolute) 값만 쓴다. 후면 카메라가 향하는 방향
        const a = e.alpha * D2R, b = (e.beta || 0) * D2R, g = (e.gamma || 0) * D2R;
        const east = -(Math.cos(g) * Math.sin(a) * Math.sin(b) + Math.cos(a) * Math.sin(g));
        const north = -(Math.sin(a) * Math.sin(g) - Math.cos(a) * Math.cos(g) * Math.sin(b));
        v = Math.hypot(east, north) > 0.3 ? (Math.atan2(east, north) / D2R + 360) % 360 : (360 - e.alpha) % 360;
      }
      if (v != null) setH({ v, at: performance.now() });
    };
    const evName = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    window.addEventListener(evName, on);
    const t = window.setInterval(() => tick(n => n + 1), 1000);
    return () => { window.removeEventListener(evName, on); window.clearInterval(t); };
  }, [enabled]);
  return h && performance.now() - h.at < 2000 ? h.v : null;
}

/** 후면 카메라 (HTTPS 에서만). 실패하면 false */
function useCamera(video: React.RefObject<HTMLVideoElement | null>) {
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => {
    let stream: MediaStream | null = null;
    let alive = true;
    if (!navigator.mediaDevices?.getUserMedia) { setOk(false); return; }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
      .then(s => {
        if (!alive) { s.getTracks().forEach(t => t.stop()); return; }
        stream = s;
        if (video.current) { video.current.srcObject = s; video.current.play().catch(() => {}); }
        setOk(true);
      })
      .catch(() => alive && setOk(false));
    return () => { alive = false; stream?.getTracks().forEach(t => t.stop()); };
  }, [video]);
  return ok;
}

/** sym: 지도와 같은 지정 부호 (data URI). 없으면(드론) 원형 표시. hostile: 최근접 적 계산 대상 */
interface Item { id: string; kind: 'contact' | 'uav' | 'team'; brg: number; dist: number; color: string; title: string; sub: string; sym?: string; hostile?: boolean }
const HOSTILE = ['enemy', 'unidentified', 'danger'];

export default function HudScreen({ fix, objects, targets, team, uavs, onClose, onFocus }: {
  fix: Fix | null;
  objects: SharedObject[];
  /** ATHENA·APOLLO 실시간 표적 */
  targets: Target[];
  /** 팀원 위치 (나 제외) */
  team: Position[];
  uavs: UavSortie[];
  onClose(): void;
  /** 표적을 눌렀을 때: 지도에서 보기 */
  onFocus(id: string): void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const cam = useCamera(video);
  const compass = useCompass();
  const [perm, setPerm] = useState<string | null>(null);
  const [offset, setOffset] = useState(0); // 끌어서 맞춘 보정값(°)
  const drag = useRef<{ x: number; o: number } | null>(null);
  const gpsHeading = fix?.speed && fix.speed > 0.5 && fix.heading != null ? fix.heading : null;
  const src = compass != null ? '나침반' : gpsHeading != null ? 'GPS 진행' : '수동';
  const heading = (((compass ?? gpsHeading ?? 0) + offset) % 360 + 360) % 360;

  const items: Item[] = [];
  if (fix) {
    for (const o of objects) {
      if (o.kind !== 'contact' || o.data.geom?.type !== 'Point') continue;
      const aff = String(o.data.affiliation || 'unidentified');
      const twin = apolloTwin(o);
      if (twin && targets.some(t => t.id === twin)) continue; // 실시간 표적으로 보인다
      const [lon, lat] = o.data.geom.coordinates as [number, number];
      const dist = distanceNm(fix.lat, fix.lon, lat, lon) * 1852;
      if (dist > RANGE_M) continue;
      items.push({
        id: o.id, kind: 'contact', brg: bearingDeg(fix.lat, fix.lon, lat, lon), dist, color: (STATUS[aff] || STATUS.unidentified).color,
        title: `${o.data.tn ? `${String(o.data.tn)} ` : ''}${o.data.label || '접촉'}`,
        sub: `${o.data.count ? `${String(o.data.count)}명 · ` : ''}${String(o.data.activity || '')}${o.data.uav ? ' · UAV 탐지' : ''}`,
        sym: svgUri(unitSvg(String(o.data.symbol || 'land'), aff, SYM_PX, o.data.echelon ? String(o.data.echelon) : undefined)),
        hostile: HOSTILE.includes(aff),
      });
    }
    for (const t of targets) {
      if (isOwnShip(t)) continue;
      const dist = distanceNm(fix.lat, fix.lon, t.latitude, t.longitude) * 1852;
      if (dist > RANGE_M) continue;
      items.push({ id: t.id, kind: 'contact', brg: bearingDeg(fix.lat, fix.lon, t.latitude, t.longitude), dist, color: statusOf(t).color,
        title: targetLabel(t), sub: `${statusOf(t).ko}${t.source_type === 'apollo' ? ' · 아폴로 실시간' : ''}`, sym: svgUri(targetSvg(t, SYM_PX)), hostile: HOSTILE.includes(String(t.status)) });
    }
    const now = Date.now();
    for (const p of team) {
      const dist = distanceNm(fix.lat, fix.lon, p.lat, p.lon) * 1852;
      if (dist > RANGE_M) continue;
      const st = staleness(p.t, now);
      items.push({ id: p.user_id, kind: 'team', brg: bearingDeg(fix.lat, fix.lon, p.lat, p.lon), dist, color: STATUS.friendly.color,
        title: p.callsign || p.display_name, sub: `팀원 · 위치 ${STALE_KO[st]}${p.state === 'sos' ? ' · SOS' : ''}`,
        sym: svgUri(st === 'lost' ? staleSvg(p.symbol || 'per', SYM_PX) : unitSvg(p.symbol || 'per', 'friendly', SYM_PX)) });
    }
    for (const u of uavs) {
      if (u.state !== 'flying') continue;
      const dist = distanceNm(fix.lat, fix.lon, u.pos[1], u.pos[0]) * 1852;
      items.push({ id: u.id, kind: 'uav', brg: bearingDeg(fix.lat, fix.lon, u.pos[1], u.pos[0]), dist, color: '#7dd3fc',
        title: u.callsign, sub: `ALT ${u.alt}m · ${Math.round(u.progress * 100)}% · 탐지 ${u.detected}` });
    }
  }
  const placed: { x: number; y: number }[] = [];
  const nearest = items.filter(i => i.hostile).sort((a, b) => a.dist - b.dist)[0];

  const down = (e: RPointerEvent) => { drag.current = { x: e.clientX, o: offset }; };
  const move = (e: RPointerEvent) => {
    if (!drag.current) return;
    // 화면을 오른쪽으로 끌면 시야가 왼쪽으로 돈다
    setOffset(drag.current.o - ((e.clientX - drag.current.x) / window.innerWidth) * FOV);
  };
  const up = () => { drag.current = null; };

  // 방위 눈금: 시야 ±FOV/2 + 여유, 5° 간격
  const ticks: { a: number; x: number }[] = [];
  for (let a = Math.ceil((heading - FOV / 2 - 10) / 5) * 5; a <= heading + FOV / 2 + 10; a += 5) {
    ticks.push({ a: ((a % 360) + 360) % 360, x: 50 + (norm180(a - heading) / FOV) * 100 });
  }
  const CARD: Record<number, string> = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };

  return (
    <div className="hud-screen" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerLeave={up}>
      <video ref={video} className="hud-cam" muted playsInline autoPlay />
      {cam === false && <div className="hud-nocam" />}
      <div className="hud-reticle" aria-hidden />

      <div className="hud-tape mono" aria-hidden>
        {ticks.map(t => (
          <span key={t.a} className={`hud-tick ${t.a % 15 === 0 ? 'major' : ''}`} style={{ left: `${t.x}%` }}>
            {t.a % 15 === 0 && <b>{CARD[t.a] ?? pad3(t.a)}</b>}
          </span>
        ))}
        <i className="hud-caret" />
      </div>
      <div className="hud-head mono">
        <b>{pad3(heading)}°</b>
        <small>{src}{offset ? ` · 보정 ${offset > 0 ? '+' : ''}${Math.round(offset)}°` : ''}</small>
        {compass == null && needsCompassPermission() && (
          <button type="button" className="btn btn-sm hud-compass-btn" onPointerDown={e => e.stopPropagation()}
            onClick={() => askCompass().then(r => setPerm(r))}>
            {perm === 'denied' ? '나침반 권한 거부됨 · 설정 > Safari > 동작 및 방향 허용' : '나침반 켜기'}
          </button>
        )}
      </div>

      {items.map(it => {
        const rel = norm180(it.brg - heading);
        if (Math.abs(rel) > FOV / 2) {
          return (
            <button key={it.id} type="button" className={`hud-edge ${rel < 0 ? 'left' : 'right'}`} style={{ ['--c' as string]: it.color }}
              onClick={() => onFocus(it.id)} onPointerDown={e => e.stopPropagation()}>
              {rel < 0 ? '◀ ' : ''}<span className="mono">{it.title} {fmtDist(it.dist)}</span>{rel > 0 ? ' ▶' : ''}
            </button>
          );
        }
        // 가로: 방위, 세로: 거리 (가까울수록 아래 — 지평선 아래 땅 위에 있는 것처럼)
        const x = 50 + (rel / FOV) * 100;
        const y = 44 + 26 * (1 - Math.min(1, Math.log10(1 + it.dist / 50) / Math.log10(1 + RANGE_M / 50)));
        // 라벨 겹침: 가까이 붙은 마커가 이미 있으면 그 수만큼 라벨을 한 줄씩 아래로 내린다
        const row = placed.filter(q => Math.abs(q.x - x) < 45 && Math.abs(q.y - y) < 6).length;
        placed.push({ x, y });
        return (
          <button key={it.id} type="button" className={`hud-mark ${it.kind}${x > 70 ? ' r' : x < 30 ? ' l' : ''}`}
            style={{ left: `${x}%`, top: `${y}%`, ['--c' as string]: it.color, ['--row' as string]: row }}
            onClick={() => onFocus(it.id)} onPointerDown={e => e.stopPropagation()}>
            {it.sym ? <img className="hud-sym" src={it.sym} alt="" draggable={false} /> : <i className="hud-glyph" />}
            <span className="hud-label mono"><b>{it.title}</b><small>{fmtDist(it.dist)} · {pad3(it.brg)}° · {it.sub}</small></span>
          </button>
        );
      })}

      <div className="hud-bottom glass mono" onPointerDown={e => e.stopPropagation()}>
        {!fix ? <span className="muted">GPS 위치를 잡는 중 — 위치가 있어야 표적을 겹칠 수 있습니다</span> : (
          <>
            <span>최근접 적 {nearest ? <b style={{ color: nearest.color }}>{nearest.title} {fmtDist(nearest.dist)} · {pad3(nearest.brg)}°</b> : <b>없음</b>}</span>
            <span>드론 {uavs.filter(u => u.state === 'flying').map(u => `${u.callsign} ${Math.round(u.progress * 100)}%`).join(' · ') || '없음'}</span>
            <span className="muted">{cam === false ? '카메라 없음(HTTPS·권한 확인)' : ''}{compass == null ? ' · 화면을 좌우로 끌어 방위 맞추기' : ''}</span>
          </>
        )}
        <button type="button" className="btn btn-sm" onClick={onClose}>닫기</button>
      </div>
    </div>
  );
}
