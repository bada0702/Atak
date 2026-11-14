import { useMemo, useState } from 'react';
import { cpa, primaryThreat, type Reference } from '../estimate';
import { bearingDeg, destination, distanceNm, dm, dms, pad3, parseTime, type GeoState } from '../geo';
import type { LngLat, MapViewState } from '../map/MapView';
import type { EnvValues } from '../athena';
import { isOwnShip, statusOf, targetLabel, TYPE_KO, type LinkState, type Profile, type SessionInfo, type Target } from '../types';
import { Eyebrow, LaterButton, mmss, TypeGlyph } from '../ui/common';
import StatusBar from '../ui/StatusBar';

export interface MapControls {
  zoomBy(d: number): void;
  resetNorth(): void;
  locate(): void;
  toggleBase(): void;
  toggleMeasure(): void;
}

interface Props {
  session: SessionInfo;
  targets: Target[];
  geo: GeoState;
  link: LinkState;
  now: number;
  view: MapViewState;
  base: 'vector' | 'sat';
  followingMe: boolean;
  measuring: boolean;
  measure: LngLat[];
  wx: EnvValues | null;
  selected: Target | null;
  followingTarget: boolean;
  reference: Reference | null;
  controls: MapControls;
  onSelect(id: string | null): void;
  onFollowTarget(): void;
  onOpenStatus(): void;
  onProfile(p: Profile): void;
  onLogout(): void;
  gpsBeaconActive?: boolean;
  onToggleGpsBeacon?(): void;
  onDeleteTarget?(id: string): void;
  asideCollapsed?: boolean;
  onToggleAside?(): void;
}

const STATUS_RANK: Record<string, number> = { enemy: 0, danger: 1, unidentified: 2, neutral: 3, friendly: 4 };
const SOURCE_KO: Record<string, string> = { simulator: '시뮬레이터', manual: '수동 입력', udp: '센서·연동' };

/** 지도 축척 1:N (96dpi 화면 기준) */
function scale(view: MapViewState) {
  const mpp = (156543.03392 * Math.cos((view.lat * Math.PI) / 180)) / 2 ** view.zoom;
  const n = mpp * 3779.5;
  if (n >= 1_000_000) return `1:${(n / 1_000_000).toFixed(1)}M`;
  return `1:${Math.round(n / 1000)}K`;
}

function cpaText(c: ReturnType<typeof cpa>) {
  if (c.minutes == null) return `현재 ${c.range.toFixed(1)}NM · 멀어지는 중`;
  const m = Math.round(c.minutes);
  return `최근접 ${c.cpa.toFixed(1)}NM · 약 ${m < 1 ? '1분 이내' : m >= 120 ? `${Math.round(m / 60)}시간` : `${m}분`}`;
}

export default function MapScreen(p: Props) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const rows = useMemo(() => [...p.targets].sort((a, b) =>
    (STATUS_RANK[a.status || ''] ?? 2.5) - (STATUS_RANK[b.status || ''] ?? 2.5) || (b.threat_score ?? 0) - (a.threat_score ?? 0)),
  [p.targets]);
  const threat = useMemo(() => primaryThreat(p.reference, p.targets), [p.reference, p.targets]);
  const fix = p.geo.fix;
  const own = p.targets.find(isOwnShip);
  const measureText = p.measure.length === 2
    ? `${pad3(bearingDeg(p.measure[0][1], p.measure[0][0], p.measure[1][1], p.measure[1][0]))}° · ${distanceNm(p.measure[0][1], p.measure[0][0], p.measure[1][1], p.measure[1][0]).toFixed(2)}NM`
    : p.measure.length === 1 ? '끝점을 누르세요' : '시작점을 누르세요';
  const c = p.controls;

  return (
    <div className="screen map-screen">
      <div className="map-hud">
        <StatusBar
          className="sb-map"
          geo={p.geo}
          now={p.now}
          link={p.link}
          gpsBeaconActive={p.gpsBeaconActive}
          onToggleGpsBeacon={p.onToggleGpsBeacon}
          onProfile={p.onProfile}
          onLogout={p.onLogout}
        />

        {/* 선택 표적 속력선/최근접 추정 범례 (상단 좌측) */}
        {p.selected && (
          <div className="pill-row">
            <button type="button" className="glass pill-btn" aria-label="상황도로" onClick={() => p.onSelect(null)}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M15 5l-7 7 7 7" /></svg>
            </button>
            <span className="glass pill legend"><i className="lg-solid" />속력선 (6분 뒤)<i className="lg-dash" />최근접 추정</span>
          </div>
        )}

        {p.asideCollapsed && (
          <button
            type="button"
            className="glass pill sitrep-pill"
            onClick={p.onToggleAside}
            title={p.selected ? '표적 상세 정보 펼치기' : '상황 요약 펼치기'}
            aria-label="상황 요약 펼치기"
          >
            <span className="sitrep-tag">{p.selected ? 'TARGET' : 'SITREP'}</span>
            <span>{p.selected ? targetLabel(p.selected) : `접촉 ${rows.length}개`}</span>
            <span className="sitrep-arrow">◀ 펼치기</span>
          </button>
        )}

        <button type="button" className="glass compass" onClick={c.resetNorth} aria-label="북쪽 위로">
          <span className="n" style={{ transform: `rotate(${-p.view.bearing}deg)` }}>N</span>
          <span className="mono">{pad3((360 - p.view.bearing) % 360)}°</span>
        </button>

        {/* 거리·방위 측정 알약 (하단 좌측 기상 알약 위) */}
        {p.measuring && <div className="glass pill measure-pill mono">{measureText}</div>}

        {/* 해상 기상 알약: 파고, 풍속, 수온, 시정 (하단 좌측) */}
        {p.wx && (
          <button type="button" className="glass pill wx-pill" onClick={p.onOpenStatus} aria-label="해상 기상 상세 보기">
            <span className="wx-tag">WX</span>
            {p.wx?.live ? (
              <>
                <span>파고 <b className={(p.wx.hs ?? 0) >= 2 ? 'warn' : ''}>{p.wx.hs?.toFixed(1)}m</b></span>
                <span>풍 {p.wx.wind_cardinal} {Math.round(p.wx.wind_kts ?? 0)}kn</span>
                {p.wx.sst != null && <span>수온 {Math.round(p.wx.sst)}℃</span>}
                {(p.wx.visibility_km ?? -1) >= 0 && <span>시정 {(p.wx.visibility_km! / 1.852).toFixed(0)}nm</span>}
              </>
            ) : <span className="muted">{p.wx ? 'ATHENA 기상 수신 불가' : '기상 확인 중'}</span>}
          </button>
        )}

        <div className="glass own-card mono">
          <span className="own-name">OWN · {fix ? (p.session.user.callsign || '나') : own ? '자함 (ATHENA)' : '위치 없음'}</span>
          {fix ? (
            <span>SOG {fix.speed != null ? (fix.speed * 1.94384).toFixed(1) : '--'}KN · COG {fix.heading != null ? `${pad3(fix.heading)}°` : '---'}</span>
          ) : own ? (
            <span>SOG {(own.speed ?? 0).toFixed(1)}KN · COG {pad3(own.heading ?? 0)}°</span>
          ) : <span className="muted">GPS·자함 위치 없음</span>}
          <span className="muted">SCALE {scale(p.view)}</span>
        </div>
      </div>

      <aside className={`glass aside ${p.asideCollapsed ? 'collapsed' : ''}`}>
        {/* 우측 상황요약 패널 접기/펼치기 핸들 (패널 가장자리) */}
        <button
          type="button"
          className={`aside-edge-toggle glass ${p.asideCollapsed ? 'collapsed' : ''}`}
          onClick={p.onToggleAside}
          title={p.asideCollapsed ? '상황 요약 펼치기' : '상황 요약 접기'}
          aria-label={p.asideCollapsed ? '상황 요약 펼치기' : '상황 요약 접기'}
        >
          <span className="toggle-icon">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              {p.asideCollapsed ? <path d="M15 18l-6-6 6-6" /> : <path d="M9 18l6-6-6-6" />}
            </svg>
          </span>
          <span className="toggle-label mono">
            {p.asideCollapsed ? `SITREP (${rows.length})` : '접기'}
          </span>
        </button>

        {p.selected ? (
          <TargetPanel
            t={p.selected}
            reference={p.reference}
            now={p.now}
            following={p.followingTarget}
            onFollow={p.onFollowTarget}
            onDelete={() => p.onDeleteTarget && p.onDeleteTarget(p.selected!.id)}
            onToggleAside={p.onToggleAside}
          />
        ) : (
          <>
            <div className="aside-head">
              <span className="eyebrow">SITREP</span>
              <span className="aside-title">상황 요약</span>
              <span className="chips">
                <span className={`chip ${p.link.online && p.link.athena ? 'ok' : 'warn'}`}>LINK {p.link.online ? (p.link.athena ? 'ON' : 'GW') : 'OFF'}</span>
                <span className="chip est">규칙 추정</span>
              </span>
              {p.onToggleAside && (
                <button
                  type="button"
                  className="btn-aside-close"
                  onClick={p.onToggleAside}
                  title="상황 요약 창 접기"
                  aria-label="상황 요약 창 접기"
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <path d="M9 18l6-6-6-6" />
                  </svg>
                </button>
              )}
            </div>
            <EstimateCard threat={threat} reference={p.reference} dismissed={dismissed}
              onDetail={id => p.onSelect(id)} onDismiss={id => setDismissed(id)} />
            <Eyebrow right={<span className="mono">{String(rows.length).padStart(2, '0')}</span>}>CONTACTS</Eyebrow>
            <ul className="contacts">
              {rows.map(t => {
                const st = statusOf(t);
                const alertRow = t.status === 'enemy' || t.status === 'unidentified' || t.status === 'danger';
                return (
                  <li key={t.id}>
                    <button type="button" className={`contact ${alertRow ? 'hot' : ''}`} style={{ ['--st' as string]: st.color }}
                      onClick={() => p.onSelect(t.id)}>
                      <TypeGlyph t={t} />
                      <span className="c-name">{isOwnShip(t) ? '자함' : targetLabel(t)} <em>{st.ko}</em></span>
                      <span className="c-num mono">{t.speed != null ? `${String(Math.round(t.speed)).padStart(2, '0')}KN` : '--'}</span>
                      <span className="c-age mono">{mmss(parseTime(t.last_update), p.now)}</span>
                    </button>
                  </li>
                );
              })}
              {!rows.length && <li className="muted small pad">표시할 표적이 없습니다.</li>}
            </ul>
          </>
        )}
      </aside>
    </div>
  );
}

function EstimateCard({ threat, reference, dismissed, onDetail, onDismiss }: {
  threat: ReturnType<typeof primaryThreat>; reference: Reference | null; dismissed: string | null;
  onDetail(id: string): void; onDismiss(id: string): void;
}) {
  if (!reference) {
    return <div className="est-card"><div className="est-head"><span className="est-tag">추정</span></div>
      <div className="est-title">기준 위치가 없습니다</div>
      <div className="est-sub">GPS 또는 ATHENA 자함 위치가 있어야 접근 표적을 계산합니다.</div></div>;
  }
  if (!threat) {
    return <div className="est-card calm"><div className="est-head"><span className="est-tag">추정</span><span className="mono">{reference.label} 기준</span></div>
      <div className="est-title">적·미식별 표적 없음</div></div>;
  }
  if (dismissed === threat.t.id) return null;
  const st = statusOf(threat.t);
  return (
    <div className="est-card">
      <div className="est-head"><span className="est-tag">추정</span><span className="mono">규칙 · {reference.label} 기준</span></div>
      <div className="est-title">{targetLabel(threat.t)}, {cpaText(threat.c)}</div>
      <div className="est-sub">{st.ko} · 침로 {pad3(threat.t.heading ?? 0)}° 유지, {Math.round(threat.t.speed ?? 0)}kn 가정</div>
      <div className="est-actions">
        <button type="button" className="btn btn-est" onClick={() => onDetail(threat.t.id)}>표적 상세</button>
        <button type="button" className="btn btn-ghost" onClick={() => onDismiss(threat.t.id)}>확인</button>
      </div>
    </div>
  );
}

type DetailTab = 'tactics' | 'specs' | 'predict';

function TargetPanel({ t, reference, now, following, onFollow, onDelete, onToggleAside }: {
  t: Target; reference: Reference | null; now: number; following: boolean; onFollow(): void; onDelete?(): void; onToggleAside?(): void;
}) {
  const [tab, setTab] = useState<DetailTab>('tactics');
  const st = statusOf(t);
  const updated = parseTime(t.last_update);
  const stale = updated != null && now - updated > 60_000;
  const c = reference && !isOwnShip(t) ? cpa(reference, t) : null;
  const brg = reference ? bearingDeg(reference.lat, reference.lon, t.latitude, t.longitude) : null;
  const rngKm = c ? (c.range * 1.852).toFixed(1) : null;

  // 미래 예상 이동 위치 (Dead Reckoning)
  const spd = t.speed ?? 0;
  const hdg = t.heading ?? 0;
  const p6 = destination(t.latitude, t.longitude, hdg, spd * (6 / 60));
  const p15 = destination(t.latitude, t.longitude, hdg, spd * (15 / 60));
  const p30 = destination(t.latitude, t.longitude, hdg, spd * (30 / 60));

  const weaponList = (t.weapons || '').split(/[,·/]/).map(s => s.trim()).filter(Boolean);

  return (
    <div className="target-panel" style={{ ['--st' as string]: st.color }}>
      <div className="tp-head">
        <div>
          <div className="tp-title">
            <b className="mono">{isOwnShip(t) ? '자함' : targetLabel(t)}</b>
            {t.hull_number && <span className="hull-tag mono">{t.hull_number}</span>}
            <span>{st.ko} {TYPE_KO[t.type || ''] || ''}접촉</span>
          </div>
          <div className="tp-sub">
            {t.name && t.name !== targetLabel(t) ? `${t.name} · ` : ''}
            {t.ship_class ? `${t.ship_class} · ` : ''}
            출처: {SOURCE_KO[t.source_type || ''] || t.source_type || '-'}
          </div>
        </div>
        <div className="tp-head-badges">
          <span className={`badge ${stale ? 'stale' : 'track'}`}>{stale ? 'STALE' : 'TRACKING'}</span>
          {onToggleAside && (
            <button
              type="button"
              className="btn-aside-close"
              onClick={onToggleAside}
              title="표적 상세 창 접기"
              aria-label="표적 상세 창 접기"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
                <path d="M9 18l6-6-6-6" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {/* 위협도 & NLL 상태 배지 */}
      <div className="tp-threat-bar">
        <div className="tp-threat-info">
          <span>위협도 <b className="mono">{t.threat_score ?? 0}점</b></span>
          {t.nll_dist_km != null && (
            <span className={`nll-badge ${t.is_south ? 'breach' : 'safe'}`}>
              NLL {t.is_south ? '이남 침범' : '이북'} {t.nll_dist_km}km
            </span>
          )}
        </div>
        <div className="threat-progress">
          <div className="threat-progress-fill" style={{ width: `${Math.min(100, Math.max(0, t.threat_score ?? 0))}%` }} />
        </div>
        {t.roe && (
          <div className="roe-banner">
            <span className="roe-tag">권고</span>
            <span className="roe-text">{t.roe}</span>
          </div>
        )}
      </div>

      {/* 탭 네비게이션 */}
      <div className="tp-tabs">
        <button type="button" className={`tp-tab-btn ${tab === 'tactics' ? 'active' : ''}`} onClick={() => setTab('tactics')}>
          전술·기동
        </button>
        <button type="button" className={`tp-tab-btn ${tab === 'specs' ? 'active' : ''}`} onClick={() => setTab('specs')}>
          제원·무장
        </button>
        <button type="button" className={`tp-tab-btn ${tab === 'predict' ? 'active' : ''}`} onClick={() => setTab('predict')}>
          항적·예측
        </button>
      </div>

      {/* 탭 1: 전술·기동 */}
      {tab === 'tactics' && (
        <div className="tp-body">
          <div className="observed">
            <div className="obs-head">
              <span className="eyebrow obs">정밀 위치 제원</span>
              <span className="muted">갱신 <span className="mono">{mmss(updated, now)}</span> 전</span>
            </div>
            <div className="obs-grid">
              <div><small>위도(DMS)</small><b className="mono">{dms(t.latitude, true)}</b></div>
              <div><small>경도(DMS)</small><b className="mono">{dms(t.longitude, false)}</b></div>
              <div><small>COG · SOG</small><b className="mono">{pad3(t.heading ?? 0)}° · {Math.round(t.speed ?? 0)}KN</b></div>
              <div><small>BRG · RNG</small><b className="mono">{brg != null && c ? `${pad3(brg)}° · ${c.range.toFixed(1)}NM` : '---'}</b></div>
              <div><small>자함 거리(km)</small><b className="mono">{rngKm ? `${rngKm} km` : '---'}</b></div>
              <div><small>고도/심도</small><b className="mono">{t.altitude ? `${Math.round(t.altitude)}m` : '0m (수상)'}</b></div>
            </div>
          </div>

          {c && (
            <div className="est-card">
              <div className="est-head"><span className="est-tag">최근접 추정 (CPA)</span><span className="mono">{reference!.label} 기준</span></div>
              <div className="est-title">{cpaText(c)}</div>
              <div className="est-sub">가정: 표적 침로 {pad3(t.heading ?? 0)}°·{Math.round(t.speed ?? 0)}kn, 기준 위치 운동 유지</div>
            </div>
          )}

          {t.action_plan && (
            <div className="action-card">
              <div className="action-head"><span className="action-tag">대응 권고 방안</span></div>
              <div className="action-body">{t.action_plan}</div>
            </div>
          )}
        </div>
      )}

      {/* 탭 2: 제원·무장 */}
      {tab === 'specs' && (
        <div className="tp-body">
          <div className="spec-table">
            <div className="spec-row">
              <span className="spec-lbl">함급 / 함종</span>
              <span className="spec-val">{t.ship_class || `${TYPE_KO[t.type || ''] || ''} 접촉`}</span>
            </div>
            {t.hull_number && (
              <div className="spec-row">
                <span className="spec-lbl">함번</span>
                <span className="spec-val mono">{t.hull_number}</span>
              </div>
            )}
            {t.displacement && (
              <div className="spec-row">
                <span className="spec-lbl">배수량</span>
                <span className="spec-val mono">{t.displacement}</span>
              </div>
            )}
            {t.dimensions && (
              <div className="spec-row">
                <span className="spec-lbl">크기(전장×선폭×흘수)</span>
                <span className="spec-val mono">{t.dimensions}</span>
              </div>
            )}
            {t.propulsion && (
              <div className="spec-row">
                <span className="spec-lbl">추진 기관</span>
                <span className="spec-val">{t.propulsion}</span>
              </div>
            )}
            {t.crew && (
              <div className="spec-row">
                <span className="spec-lbl">승조원</span>
                <span className="spec-val">{t.crew}</span>
              </div>
            )}
            {t.sensors && (
              <div className="spec-row">
                <span className="spec-lbl">센서·탐지장비</span>
                <span className="spec-val">{t.sensors}</span>
              </div>
            )}
          </div>

          <div className="weapons-box">
            <div className="eyebrow">ARMAMENTS 무장 구성</div>
            {weaponList.length > 0 ? (
              <div className="weapon-tags">
                {weaponList.map((w, idx) => (
                  <span key={idx} className="weapon-chip">{w}</span>
                ))}
              </div>
            ) : (
              <div className="muted small pad">식별된 무장 정보가 없습니다.</div>
            )}
          </div>
        </div>
      )}

      {/* 탭 3: 항적·예측 */}
      {tab === 'predict' && (
        <div className="tp-body">
          <div className="predict-box">
            <div className="eyebrow">DEAD RECKONING 기동 예측</div>
            <div className="predict-list">
              <div className="predict-item">
                <span className="predict-time mono">+6분</span>
                <span className="predict-coord mono">{dm(p6[1], true)} {dm(p6[0], false)}</span>
                <span className="predict-dist mono">+{(spd * 0.1).toFixed(1)}NM</span>
              </div>
              <div className="predict-item">
                <span className="predict-time mono">+15분</span>
                <span className="predict-coord mono">{dm(p15[1], true)} {dm(p15[0], false)}</span>
                <span className="predict-dist mono">+{(spd * 0.25).toFixed(1)}NM</span>
              </div>
              <div className="predict-item">
                <span className="predict-time mono">+30분</span>
                <span className="predict-coord mono">{dm(p30[1], true)} {dm(p30[0], false)}</span>
                <span className="predict-dist mono">+{(spd * 0.5).toFixed(1)}NM</span>
              </div>
            </div>
          </div>

          <div className="meta-box">
            <div className="eyebrow">SYSTEM METADATA</div>
            <div className="meta-row"><span>표적 식별자</span><b className="mono">{t.id}</b></div>
            <div className="meta-row"><span>전술 번호</span><b className="mono">{t.tn || '-'}</b></div>
            <div className="meta-row"><span>데이터 출처</span><span>{t.source_type || '수동/센서 연동'}</span></div>
            <div className="meta-row"><span>마지막 갱신</span><span className="mono">{t.last_update || '-'}</span></div>
          </div>
        </div>
      )}

      <div className="tp-actions">
        <button type="button" className={`btn ${following ? 'btn-on' : ''}`} onClick={onFollow}>
          {following ? '고정 해제' : '추적 고정'}
        </button>
        {onDelete && !isOwnShip(t) && (
          <button type="button" className="btn btn-danger-action" onClick={onDelete} title="표적 격파 및 지도에서 영구 삭제">
            격파·삭제
          </button>
        )}
        <LaterButton stage="5단계" className="btn-primary-later">정찰 요청</LaterButton>
        <LaterButton stage="6단계">CoT 공유</LaterButton>
      </div>
      <p className="note">추정 및 권고는 전술 판단 보조 정보이며 최종 결심은 지휘관이 합니다.</p>
    </div>
  );
}
