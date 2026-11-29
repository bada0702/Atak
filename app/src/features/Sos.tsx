import { activeSos, useTac } from '../core/tactical';
import { bearingDeg, distanceNm, mgrs, pad3 } from '../geo';
import type { LngLat } from '../map/MapView';
import type { SharedObject } from '../types';
import { HoldButton } from '../ui/Sheet';
import { geomCenter } from './sheets';
import { sosAlarmOn, useSosAlarm } from './sosAlarm';

/**
 * 비상 발신. 2초를 눌러야 발신된다 (오작동 방지). 원형 메뉴 아래에 고정되어 어느 화면에서나 보인다
 * (회전 항목에는 넣지 않는다 — 돌리다 잘못 누르지 않게).
 * 발신하면 팀 전체에 공유 객체(sos)로 퍼지고, 내 위치 보고에도 SOS 상태가 붙는다.
 */
export function SosButton({ myActive, fallback, onRaise }: { myActive: boolean; fallback(): LngLat | null; onRaise(id: string): void }) {
  const tac = useTac();
  if (myActive) return null;
  return (
    <HoldButton ms={2000} className="sos-btn lg" title="2초 길게 눌러 비상 발신"
      onHold={() => {
        const fix = tac.geo.fix;
        const loc: LngLat | null = fix ? [fix.lon, fix.lat] : fallback();
        if (!loc) { tac.toast('위치를 알 수 없어 비상을 보낼 수 없습니다', 'bad'); return; }
        const id = tac.put('sos', {
          geom: { type: 'Point', coordinates: loc },
          note: fix ? `GPS ±${Math.round(fix.accuracy)}m` : '위치 불명 — 지도 중심 기준',
        }, { label: '비상 경보' });
        onRaise(id);
        tac.toast(tac.link.online ? '비상 발신 · 팀 전체에 경보' : '통신 두절 · 연결되는 즉시 비상을 보냅니다', 'bad', 5000);
      }}>
      <b>SOS</b><small>2초</small>
    </HoldButton>
  );
}

/** 진행 중인 비상: 내 것은 해제 버튼, 남의 것은 수신 확인·위치 버튼 */
export function SosBanner({ onFocus, onGuide }: { onFocus(id: string): void; onGuide(id: string): void }) {
  const tac = useTac();
  const me = tac.session.user.id;
  const list = Object.values(tac.objects).filter(activeSos).sort((a, b) => b.created_at.localeCompare(a.created_at));
  useSosAlarm(sosAlarmOn(list, me));
  if (!list.length) return null;
  const fix = tac.geo.fix;
  const mine = list.filter(o => o.author_id === me);
  const others = list.filter(o => o.author_id !== me);
  const info = (o: SharedObject) => {
    const c = o.data.geom ? geomCenter(o.data.geom) : null;
    if (!c) return '';
    const pos = `MGRS ${mgrs(c[1], c[0])}`;
    if (!fix) return pos;
    const d = distanceNm(fix.lat, fix.lon, c[1], c[0]);
    return `${pos} · ${pad3(bearingDeg(fix.lat, fix.lon, c[1], c[0]))}° ${d < 1 ? `${Math.round(d * 1852)}m` : `${d.toFixed(1)}NM`}`;
  };
  return (
    <>
      {others.length > 0 && <div className="sos-edge" aria-hidden />}
      <div className="sos-stack">
        {mine.map(o => (
          <div key={o.id} className="sos-bar lg mine" role="alert">
            <span className="sos-dot" />
            <div className="sos-text"><b>비상 발신 중{o.pending ? ' · 전송 대기' : ''}</b><span className="mono">수신 확인 {o.data.acks?.length || 0} · {o.data.acks?.map(a => a.callsign).join(', ')}</span></div>
            <HoldButton ms={900} className="btn" onHold={() => tac.setStatus(o.id, 'cancelled')}>길게 눌러 해제</HoldButton>
          </div>
        ))}
        {others.map(o => {
          const acked = o.data.acks?.some(a => a.user_id === me);
          return (
            <div key={o.id} className="sos-bar lg" role="alert">
              <span className="sos-dot" />
              <div className="sos-text"><b>SOS · {o.callsign || o.author_name}</b><span className="mono">{info(o)}</span></div>
              <button type="button" className="btn" onClick={() => onFocus(o.id)}>위치</button>
              <button type="button" className="btn" onClick={() => onGuide(o.id)}>유도</button>
              <button type="button" className={`btn ${acked ? 'btn-on' : 'btn-danger'}`} disabled={acked} onClick={() => tac.ack(o.id)}>{acked ? '확인함' : '수신 확인'}</button>
            </div>
          );
        })}
      </div>
    </>
  );
}

/** 유도선 막대: 기준 위치에서 대상까지 방위·거리·예상 도착 */
export function GuideBar({ label, to, from, speedKn, onClose }: {
  label: string; to: LngLat; from: { lat: number; lon: number; label: string } | null; speedKn: number; onClose(): void;
}) {
  if (!from) {
    return (
      <div className="guide-bar lg">
        <div className="gb-main"><b>{label}</b><span className="muted">기준 위치(GPS·자함)가 없어 방위를 계산할 수 없습니다</span></div>
        <button type="button" className="btn" onClick={onClose}>해제</button>
      </div>
    );
  }
  const brg = bearingDeg(from.lat, from.lon, to[1], to[0]);
  const d = distanceNm(from.lat, from.lon, to[1], to[0]);
  const eta = speedKn > 0.5 ? Math.round((d / speedKn) * 60) : null;
  return (
    <div className="guide-bar lg">
      <div className="gb-dial" style={{ ['--brg' as string]: `${brg}deg` }} aria-hidden><i /></div>
      <div className="gb-main">
        <b>{label}</b>
        <span className="mono">{pad3(brg)}° · {d < 1 ? `${Math.round(d * 1852)}m` : `${d.toFixed(2)}NM (${(d * 1.852).toFixed(1)}km)`}{eta != null ? ` · 약 ${eta < 1 ? '1분 이내' : eta >= 60 ? `${Math.floor(eta / 60)}시간 ${eta % 60}분` : `${eta}분`}` : ''}</span>
        <span className="muted small">{from.label} 기준{eta == null ? ' · 정지 중이라 도착 시간 없음' : ''}</span>
      </div>
      <button type="button" className="btn" onClick={onClose}>해제</button>
    </div>
  );
}
