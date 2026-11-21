import { api } from '../core/api';
import { pad3 } from '../geo';
import type { UavSortie } from '../types';

const remain = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/**
 * 드론 정찰 HUD (지도 위 가운데 상단): 기체별 고도·속도·방위·진행률·탐지 수.
 * 누르면 기체 위치로 이동하고, ✕ 는 정찰을 중지한다. (CSS 는 glass.css 의 출격 임무 HUD 배너)
 */
export function UavHud({ uavs, token, onFocus, onError }: {
  uavs: UavSortie[];
  token: string;
  onFocus(pos: [number, number]): void;
  onError(msg: string): void;
}) {
  if (!uavs.length) return null;
  const stop = (u: UavSortie) => {
    if (!window.confirm(`${u.callsign} 정찰을 중지할까요?`)) return;
    api(token, `/api/uav/${encodeURIComponent(u.id)}`, { method: 'DELETE' }).catch(e => onError(e.message));
  };
  return (
    <div className="mission-hud-bar">
      {uavs.map(u => (
        <div key={u.id} className="mission-pill mono" role="button" tabIndex={0} onClick={() => onFocus(u.pos)}
          onKeyDown={e => e.key === 'Enter' && onFocus(u.pos)} title="드론 위치로 이동">
          {u.state === 'flying' && <span className="mission-glow-dot" />}
          <span className="mission-type-tag">{u.kind === 'apollo' ? 'LIVE' : 'UAV'}</span>
          <span className="mission-asset-name">{u.callsign}</span>
          {u.kind === 'apollo' ? (
            <span className="mission-status-chip">{u.alt}m {Math.round(u.speed * 3.6)}km/h {pad3(u.heading)}° · 적 {u.detected}</span>
          ) : <>
          <span className="mission-target-text">
            {u.state === 'flying'
              ? `${u.alt}m ${Math.round(u.speed * 3.6)}km/h ${pad3(u.heading)}°`
              : '임무 종료'}
          </span>
          <span className="mission-status-chip">
            {Math.round(u.progress * 100)}%{u.state === 'flying' ? ` ${remain(u.remain_s)}` : ''} · 탐지 {u.detected}
          </span>
          </>}
          {u.state === 'flying' && u.kind !== 'apollo' && (
            <button type="button" className="mission-cancel-btn" aria-label={`${u.callsign} 정찰 중지`}
              onClick={e => { e.stopPropagation(); stop(u); }}>✕</button>
          )}
        </div>
      ))}
    </div>
  );
}
