import { useMemo, useRef, useState } from 'react';
import { useFileUrl } from '../core/api';
import { optimizeImageFile } from '../core/media';
import { useTac } from '../core/tactical';
import { cpa, primaryThreat, type Reference } from '../estimate';
import { bearingDeg, destination, distanceNm, distKm, dm, dms, pad3, parseTime, type GeoState } from '../geo';
import type { BaseLayer, LngLat, MapViewState } from '../map/MapView';
import type { EnvValues } from '../athena';
import { isOwnShip, statusOf, targetLabel, TYPE_KO, type LinkState, type SessionInfo, type SharedObject, type Target } from '../types';
import { Eyebrow, mmss, TypeGlyph } from '../ui/common';
import StatusBar from '../ui/StatusBar';
import { fmtLength } from '../map/measure';
import { OPEN_TASK, TASK_STATE } from '../features/TaskSheet';
import { isTargetReport } from '../features/sheets';
import { PttOverlay } from '../features/PttOverlay';
import { OpsFlowBar, QuickOpsRow, type FlowCounts } from '../features/OpsFlow';
import type { OpsStepKey } from '../features/opsFlow';

/** 첨부 사진·영상은 Authorization 헤더로 받아 blob URL 로만 그린다 (토큰을 URL 쿼리에 붙이지 않는다). */
function AuthedImage({ token, url, alt, loading }: { token: string; url?: string | null; alt: string; loading?: 'eager' | 'lazy' }) {
  const src = useFileUrl(token, url);
  if (!src) return <span className="small muted">불러오는 중…</span>;
  return <img src={src} alt={alt} loading={loading} />;
}

function AuthedVideo({ token, url, controls, autoPlay, preload }: { token: string; url?: string | null; controls?: boolean; autoPlay?: boolean; preload?: 'none' | 'metadata' | 'auto' }) {
  const src = useFileUrl(token, url);
  if (!src) return <span className="small muted">불러오는 중…</span>;
  return <video src={src} controls={controls} autoPlay={autoPlay} playsInline preload={preload} />;
}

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
  base: BaseLayer;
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
  /** 표적 위치로 정찰·화력 요청 */
  onRequestAt(type: 'isr' | 'fires', t: Target): void;
  /** 화력·유도 도구를 연다 (CFF·수정사격·유도·LOS·통제구역) */
  onOpenFire(): void;
  /** 이 표적을 표적으로 화력·유도 도구를 연다 */
  onFireAt(t: Target): void;
  /** 야전키트(HLZ 경사도·Bloodhound 추적·Geofence 경계)를 연다 */
  onOpenField(): void;
  /** 9-Line MEDEVAC 의무후송 시트를 연다 */
  onOpenMedevac(): void;
  /** 이 표적 위치로 9-Line 의무후송을 연다 (① SITREP → ③ 실행) */
  onOpenMedevacAt?(t: Target): void;
  /** 이 표적을 지도에서 추적 고정한다 */
  onTrackTarget?(t: Target): void;
  /** 4단계 작전 흐름 막대 · 단계 이동 */
  onGoStep?(k: OpsStepKey): void;
  flowCounts?: FlowCounts;
  /** Bloodhound 추적 중인 표적 id */
  bloodhoundId: string | null;
  /** 선택 표적의 Bloodhound 추적 켜기/끄기 */
  onBloodhound(t: Target): void;
  /** Bloodhound 실시간 추적 배지 (켜져 있을 때 상시 표시) */
  bloodhoundBadge: { label: string; bearingText: string; distanceText: string; etaText: string } | null;
  onBloodhoundOff(): void;
  /** 이 표적으로 임무를 만든다 */
  onTaskAt(t: Target): void;
  /** 임무 화면에서 그 임무를 연다 */
  onOpenTask(id: string): void;
  /** 표적 위치에 접촉 보고 (오식별·격파 등 팀에 알림) */
  onReportAt(t: Target): void;
  /** 표적 정보를 교신망에 공유 */
  onShareTarget(t: Target): void;
  onGuide(t: Target): void;
  asideCollapsed?: boolean;
  onToggleAside?(): void;
  /** 세로 모드 SITREP 패널 확장 (기본 60% ↔ 전체 82%) */
  asideTall?: boolean;
  onToggleAsideTall?(): void;
}

const STATUS_RANK: Record<string, number> = { enemy: 0, danger: 1, unidentified: 2, neutral: 3, friendly: 4 };
const SOURCE_KO: Record<string, string> = { simulator: '시뮬레이터', manual: '수동 입력', udp: '센서·연동', atak: 'ATAK 단말' };
const SOURCE_HINT = (s?: string) => (s === 'simulator' ? ' · 훈련 데이터' : '');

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
  const rows = useMemo(() => {
    const ref = p.reference;
    return [...p.targets].sort((a, b) => {
      // 내 위치(GPS 또는 자함)에서 가장 가까운 표적 정보부터 최상단에 위치
      if (ref) {
        const da = distanceNm(ref.lat, ref.lon, a.latitude, a.longitude);
        const db = distanceNm(ref.lat, ref.lon, b.latitude, b.longitude);
        if (Math.abs(da - db) > 0.001) {
          return da - db;
        }
      }
      return (STATUS_RANK[a.status || ''] ?? 2.5) - (STATUS_RANK[b.status || ''] ?? 2.5) ||
        (b.threat_score ?? 0) - (a.threat_score ?? 0);
    });
  }, [p.targets, p.reference]);
  const threat = useMemo(() => primaryThreat(p.reference, p.targets), [p.reference, p.targets]);
  const fix = p.geo.fix;
  const own = p.targets.find(isOwnShip);
  const measureNm = p.measure.length === 2 ? distanceNm(p.measure[0][1], p.measure[0][0], p.measure[1][1], p.measure[1][0]) : 0;
  const measureText = p.measure.length === 2
    ? `${pad3(bearingDeg(p.measure[0][1], p.measure[0][0], p.measure[1][1], p.measure[1][0]))}° · ${measureNm.toFixed(2)}NM · ${fmtLength(measureNm * 1852)}`
    : p.measure.length === 1 ? '끝점을 누르세요' : '시작점을 누르세요';

  return (
    <div className="screen map-screen">
      <div className="map-hud">
        <StatusBar className="sb-map" />

        {/* 지도 좌상단 알약 줄: 상단 상태 막대 바로 아래에 FS '화력·유도' · FK '야전키트' · 9L '의무후송' 알약과 접이식 미니 PTT 를 나란히 둔다.
            폭이 좁으면(세로 휴대폰·작은 가로 화면) 알약 줄이 두 줄로 접힌다. */}
        <div className="hud-top-pills">
          <button type="button" className="glass pill fire-open-pill" onClick={p.onOpenFire} aria-label="화력·유도 도구 열기">
            <span className="fs-tag">FS</span><span>화력·유도</span>
          </button>
          {/* 야전키트(HLZ·Bloodhound·Geofence)와 9-Line 의무후송 진입 */}
          <button type="button" className="glass pill fire-open-pill field-open-pill" onClick={p.onOpenField} aria-label="야전키트 열기">
            <span className="fs-tag fk-tag">FK</span><span>야전키트</span>
          </button>
          <button type="button" className="glass pill fire-open-pill medevac-open-pill" onClick={p.onOpenMedevac} aria-label="9-Line 의무후송 열기">
            <span className="fs-tag med-tag">9L</span><span>의무후송</span>
          </button>
          <PttOverlay />
          {p.bloodhoundBadge && (
            <div className="glass pill bh-pill" role="status" aria-label="Bloodhound 추적 배지">
              <span className="fs-tag bh-tag">BH</span>
              <b>{p.bloodhoundBadge.label}</b>
              <span className="mono">{p.bloodhoundBadge.bearingText}</span>
              <span className="mono">{p.bloodhoundBadge.distanceText}</span>
              <span className="mono bh-eta">{p.bloodhoundBadge.etaText}</span>
              <button type="button" className="bh-x" onClick={p.onBloodhoundOff} aria-label="Bloodhound 끄기">✕</button>
            </div>
          )}
        </div>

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
            <svg className="sitrep-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="square" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
          </button>
        )}

        {/* 거리·방위 측정 알약 (하단 좌측 기상 알약 위) */}
        {p.measuring && (
          <div className="glass pill measure-pill mono">
            <span>{measureText}</span>
            <button type="button" className="measure-close" onClick={p.controls.toggleMeasure} aria-label="측정 끝내기">끝내기 ✕</button>
          </div>
        )}

        {/* 해상 기상 알약: 파고, 풍속, 수온, 시정 (하단 좌측) */}
        {p.wx && (
          <button type="button" className="glass pill wx-pill" onClick={p.onOpenStatus} aria-label="해상 기상 상세 보기">
            <span className="wx-tag">WX</span>
            {p.wx?.live ? (
              <>
                <span>파고 <b className={(p.wx.hs ?? 0) >= 2 ? 'warn' : ''}>{p.wx.hs?.toFixed(1)}m</b></span>
                <span>풍 {p.wx.wind_cardinal} {Math.round(p.wx.wind_kts ?? 0)}kn</span>
                {p.wx.air_temp != null && <span>기온 {Math.round(p.wx.air_temp)}℃</span>}
                {p.wx.sst != null && <span>수온 {Math.round(p.wx.sst)}℃</span>}
                {(p.wx.visibility_km ?? -1) >= 0 && <span>시정 {(p.wx.visibility_km! / 1.852).toFixed(0)}nm</span>}
              </>
            ) : <span className="muted">{p.wx ? 'ATHENA 기상 수신 불가' : '기상 확인 중'}</span>}
          </button>
        )}

        <div className="glass own-card mono">
          {/* 3줄: 이름·축척 / 이동(km/h·방위)·오차 / 위경도·고도. 방향을 모르면 000° 대신 '-' */}
          <span className="own-name">OWN · {fix ? (p.session.user.callsign || p.session.user.display_name) : own ? '자함 (ATHENA)' : '위치 대기'}<span className="muted"> · {scale(p.view)}</span></span>
          {fix ? (
            <>
              <span>
                {fix.speed && fix.speed > 0.3
                  ? `이동 ${(fix.speed * 3.6).toFixed(1)}km/h · ${fix.heading != null ? `${pad3(fix.heading)}°` : '-'}`
                  : '정지 중'}
                <span className="muted"> · ±{Math.round(fix.accuracy)}m</span>
              </span>
              <span>{fix.lat.toFixed(5)}, {fix.lon.toFixed(5)}{fix.alt != null ? ` · ${fix.alt.toFixed(1)}m` : ''}</span>
            </>
          ) : own ? (
            <>
              <span>
                {own.speed && own.speed > 0.3
                  ? `자함 ${(own.speed * 1.852).toFixed(1)}km/h · ${own.heading != null ? `${pad3(own.heading)}°` : '-'}`
                  : '자함 정박'}
              </span>
              <span>{own.latitude.toFixed(5)}, {own.longitude.toFixed(5)}</span>
            </>
          ) : <span className="muted">GPS 수신 대기 중...</span>}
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
          <span className="toggle-icon" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="square">
              {p.asideCollapsed ? <path d="M15 18l-6-6 6-6" /> : <path d="M9 18l6-6-6-6" />}
            </svg>
          </span>
          <span className="toggle-label">SITREP</span>
          {p.asideCollapsed && <b className="toggle-count">{rows.length}</b>}
        </button>

        {p.selected ? (
          <TargetPanel
            t={p.selected}
            reference={p.reference}
            now={p.now}
            following={p.followingTarget}
            onFollow={p.onFollowTarget}
            onRequest={type => p.onRequestAt(type, p.selected!)}
            onTask={() => p.onTaskAt(p.selected!)}
            onOpenTask={p.onOpenTask}
            onReport={() => p.onReportAt(p.selected!)}
            onShare={() => p.onShareTarget(p.selected!)}
            onGuide={() => p.onGuide(p.selected!)}
            onFire={() => p.onFireAt(p.selected!)}
            onMedevac={() => p.onOpenMedevacAt?.(p.selected!)}
            bloodhoundOn={p.bloodhoundId === p.selected.id}
            onBloodhound={() => p.onBloodhound(p.selected!)}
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
            {/* 4단계 작전 흐름: ① 상황(지금) → ② 임무 → ③ 요청·실행 → ④ 현황 */}
            <OpsFlowBar compact active="sitrep" counts={p.flowCounts} onGo={p.onGoStep} />
            {/* 세로 모드: 기본 높이(약 60%) ↔ 전체(약 82%) 확장 토글 */}
            {p.onToggleAsideTall && (
              <button type="button" className="aside-expand-btn" onClick={p.onToggleAsideTall}
                aria-expanded={!!p.asideTall} aria-label={p.asideTall ? '상황 요약 기본 높이로' : '상황 요약 전체 높이로'}
                title={p.asideTall ? '기본 높이로 (약 60%)' : '전체 높이로 펼치기 (약 82%)'}>
                <span>{p.asideTall ? '▼ 기본 높이' : '▲ 전체 보기'}</span>
                <em className="mono">{p.asideTall ? '60%' : '82%'}</em>
              </button>
            )}
            <EstimateCard threat={threat} reference={p.reference} dismissed={dismissed}
              onDetail={id => p.onSelect(id)} onDismiss={id => setDismissed(id)}
              onTask={t => p.onTaskAt(t)} onFire={t => p.onFireAt(t)}
              onMedevac={t => p.onOpenMedevacAt?.(t)} onTrack={t => p.onTrackTarget?.(t)}
              following={p.followingTarget} />
            <Eyebrow right={<span className="mono">{p.reference ? `작전구역 · ${p.reference.label} 가까운 순` : '작전구역'} · {String(rows.length).padStart(2, '0')}</span>}>CONTACTS</Eyebrow>
            <ul className="contacts">
              {rows.map(t => {
                const st = statusOf(t);
                const alertRow = t.status === 'enemy' || t.status === 'unidentified' || t.status === 'danger';
                const distNm = p.reference ? distanceNm(p.reference.lat, p.reference.lon, t.latitude, t.longitude) : null;
                return (
                  <li key={t.id}>
                    <button type="button" className={`contact ${alertRow ? 'hot' : ''}`} style={{ ['--st' as string]: st.color }}
                      onClick={() => p.onSelect(t.id)}>
                      <TypeGlyph t={t} />
                      {/* 표적부호만으로는 어떤 표적인지 알 수 없어 TN과 이름을 함께 보인다 (좁으면 두 줄) */}
                      <span className="c-name">
                        <b>{isOwnShip(t) ? '자함' : t.source_type === 'contact' ? `${t.tn || 'TN 대기'} ${t.name}`
                          : t.tn && t.name && t.name !== t.tn ? `${t.tn} ${t.name}` : targetLabel(t)}</b>
                        <em>{st.ko}{t.source_type === 'contact' ? ' · 접촉 보고' : ''}</em>
                      </span>
                      {distNm != null && (
                        <span className="c-dist mono" title={`${p.reference?.label || '내 위치'}로부터 ${distNm.toFixed(2)}NM`}>
                          {distNm < 10 ? distNm.toFixed(1) : Math.round(distNm)}<small>NM</small>
                        </span>
                      )}
                      <span className="c-num mono">{t.speed != null ? `${String(Math.round(t.speed)).padStart(2, '0')}KN` : '--'}</span>
                      <span className="c-age mono">{mmss(parseTime(t.last_update), p.now)}</span>
                    </button>
                  </li>
                );
              })}
              {!rows.length && <li className="muted small pad">작전구역 안에 ATHENA 표적과 접촉 보고가 없습니다.</li>}
            </ul>
          </>
        )}
      </aside>
    </div>
  );
}

function EstimateCard({ threat, reference, dismissed, onDetail, onDismiss, onTask, onFire, onMedevac, onTrack, following }: {
  threat: ReturnType<typeof primaryThreat>; reference: Reference | null; dismissed: string | null;
  onDetail(id: string): void; onDismiss(id: string): void;
  onTask?(t: import('../types').Target): void; onFire?(t: import('../types').Target): void;
  onMedevac?(t: import('../types').Target): void; onTrack?(t: import('../types').Target): void; following?: boolean;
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
      <QuickOpsRow onTask={() => onTask?.(threat.t)} onFire={() => onFire?.(threat.t)}
        onMedevac={() => onMedevac?.(threat.t)} onTrack={() => onTrack?.(threat.t)} following={following} />
    </div>
  );
}

type DetailTab = 'tactics' | 'specs' | 'predict' | 'media';

function TargetPanel({ t, reference, now, following, onFollow, onRequest, onTask, onOpenTask, onReport, onShare, onGuide, onFire, onMedevac, bloodhoundOn, onBloodhound, onToggleAside }: {
  t: Target; reference: Reference | null; now: number; following: boolean; onFollow(): void;
  onRequest(type: 'isr' | 'fires'): void; onTask(): void; onOpenTask(id: string): void;
  onReport(): void; onShare(): void; onGuide(): void; onFire(): void; onMedevac?(): void; bloodhoundOn: boolean; onBloodhound(): void; onToggleAside?(): void;
}) {
  const tac = useTac();
  // 이 표적에 걸린 진행 중인 임무
  const missions = Object.values(tac.objects).filter(o => o.kind === 'task' && o.data.target_id === t.id && OPEN_TASK(o));
  const [tab, setTab] = useState<DetailTab>('tactics');
  const [previewMedia, setPreviewMedia] = useState<SharedObject | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 표적 관련 사진·영상 목록 (전술망 공유 객체에서 실시간 수합)
  const targetMedia = useMemo(() => {
    return Object.values(tac.objects).filter(o => {
      const matchId = o.data?.target_id === t.id;
      const nearby = o.kind === 'contact' && o.data?.geom?.type === 'Point' && (() => {
        const [lon, lat] = o.data.geom.coordinates;
        return distKm(lat, lon, t.latitude, t.longitude) <= 1.5;
      })();
      return (matchId || nearby) && !!o.data?.file?.url;
    }).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  }, [tac.objects, t.id, t.latitude, t.longitude]);

  const onUploadMedia = async (file: File | null) => {
    if (!file) return;
    try {
      tac.toast('미디어 최적화 및 업로드 준비 중…', 'info', 2000);
      let uploadFile: File = file;
      if (file.type.startsWith('image/')) {
        uploadFile = await optimizeImageFile(file);
      }
      const isVid = uploadFile.type.startsWith('video');
      const ext = isVid ? '.mp4' : '.jpg';
      const safeName = uploadFile.name || `target_${t.id}_${Date.now()}${ext}`;
      tac.put('contact', {
        geom: { type: 'Point', coordinates: [t.longitude, t.latitude] },
        target_id: t.id,
        target_name: targetLabel(t),
        label: `${targetLabel(t)} 현장 ${isVid ? '영상' : '사진'}`,
        symbol: t.symbol || t.type || 'ship',
        affiliation: t.status === 'danger' ? 'enemy' : (t.status || 'enemy'),
        observed_at: new Date().toISOString(),
      }, {
        file: { blob: uploadFile, name: safeName },
        label: `${targetLabel(t)} ${isVid ? '영상' : '사진'}`,
      });
      tac.toast(
        tac.link.online
          ? `📷 [업로드] ${targetLabel(t)} 현장 미디어가 전술망에 공유되었습니다!`
          : '통신 두절 · 보낼 함에 저장되었습니다. 연결 시 자동 업로드됩니다.',
        tac.link.online ? 'ok' : 'warn',
        4000
      );
    } catch (err) {
      tac.toast('미디어 처리 실패: ' + String(err), 'bad', 4000);
    }
  };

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

  const linkedObj = tac.objects[t.id] || Object.values(tac.objects).find(o =>
    isTargetReport(o, t) && (tac.canEdit(o) || o.author_id === tac.session.user.id)
  );

  const handleDeleteTarget = () => {
    if (linkedObj) {
      if (window.confirm(`'${t.name || targetLabel(t)}' 생성 표적을 삭제하시겠습니까?`)) {
        tac.del(linkedObj.id);
        tac.toast('생성 표적이 삭제되었습니다', 'ok');
        onToggleAside?.();
      }
    } else {
      if (window.confirm(`'${t.name || targetLabel(t)}' 표적을 삭제하시겠습니까?`)) {
        tac.del(t.id);
        tac.toast('표적이 삭제되었습니다', 'ok');
        onToggleAside?.();
      }
    }
  };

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
            출처: {SOURCE_KO[t.source_type || ''] || t.source_type || '-'}{SOURCE_HINT(t.source_type)}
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

      {/* ① 상황 → ② 임무 · ③ 화력/후송 · ① 추적 빠른 액션 */}
      {!isOwnShip(t) && <QuickOpsRow onTask={onTask} onFire={onFire} onMedevac={onMedevac} onTrack={onFollow} following={following} />}

      {/* 위협도 & NLL 상태 배지 */}
      <div className="tp-threat-bar">
        <div className="tp-threat-info">
          <span>위협도 <b className="mono">{t.threat_score != null ? `${t.threat_score}점` : 'ATHENA 미평가'}</b></span>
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
            <span className="roe-tag">ATHENA 권고</span>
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
        <button type="button" className={`tp-tab-btn ${tab === 'media' ? 'active' : ''}`} onClick={() => setTab('media')}>
          현장 사진·영상 ({targetMedia.length})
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
              <div className="action-head"><span className="action-tag">ATHENA 대응 방안</span></div>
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

      {/* 탭 4: 현장 사진·영상 (미디어 갤러리 및 모바일 촬영 업로드) */}
      {tab === 'media' && (
        <div className="tp-body tp-media-panel">
          <div className="media-upload-bar">
            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              hidden
              onChange={e => onUploadMedia(e.target.files?.[0] || null)}
            />
            <input
              ref={videoInputRef}
              type="file"
              accept="video/*"
              capture="environment"
              hidden
              onChange={e => onUploadMedia(e.target.files?.[0] || null)}
            />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,video/*"
              hidden
              onChange={e => onUploadMedia(e.target.files?.[0] || null)}
            />
            <button type="button" className="btn btn-primary" onClick={() => photoInputRef.current?.click()}>
              📷 사진 촬영
            </button>
            <button type="button" className="btn" onClick={() => videoInputRef.current?.click()}>
              🎥 영상 촬영
            </button>
            <button type="button" className="btn" onClick={() => fileInputRef.current?.click()}>
              📁 파일 선택
            </button>
          </div>

          <div className="eyebrow obs" style={{ marginTop: '10px' }}>
            현장 관측 사진·영상 ({targetMedia.length})
          </div>

          {targetMedia.length === 0 ? (
            <div className="empty-media-box">
              <div className="empty-media-icon">📷</div>
              <p>등록된 현장 사진 또는 영상이 없습니다.</p>
              <small className="muted">위 버튼을 눌러 현장 촬영 또는 선택하면 전술망 모든 단말에 실시간 동기화됩니다.</small>
            </div>
          ) : (
            <div className="target-media-grid">
              {targetMedia.map(m => {
                const f = m.data.file;
                if (!f) return null;
                const isVid = f.mime?.startsWith('video');
                return (
                  <div key={m.id} className="media-thumb-card" onClick={() => setPreviewMedia(m)}>
                    {isVid ? (
                      <div className="video-thumb-wrap">
                        {m.data.thumb ? <img src={m.data.thumb} alt="" /> : <AuthedVideo token={tac.token} url={f.url} preload="none" />}
                        <span className="play-badge">▶ 영상</span>
                      </div>
                    ) : (
                      m.data.thumb ? <img src={m.data.thumb} alt="현장 사진" loading="lazy" /> : <AuthedImage token={tac.token} url={f.url} alt="현장 사진" loading="lazy" />
                    )}
                    <div className="media-thumb-info">
                      <span className="thumb-author">{m.callsign || m.author_name}</span>
                      <span className="thumb-time mono">{m.created_at ? mmss(parseTime(m.created_at), now) : ''} 전</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {missions.length > 0 && (
        <div className="tp-missions">
          {missions.map(o => (
            <button key={o.id} type="button" className="chip" onClick={() => onOpenTask(o.id)}>
              임무 · {String(o.data.title)} · {TASK_STATE[String(o.data.status)]?.ko || ''}
            </button>
          ))}
        </div>
      )}

      <div className="tp-actions">
        {!isOwnShip(t) && <button type="button" className="btn btn-primary" onClick={onTask}>임무 등록</button>}
        <button type="button" className={`btn ${following ? 'btn-on' : ''}`} onClick={onFollow}>
          {following ? '고정 해제' : '추적 고정'}
        </button>
        <button type="button" className="btn" onClick={onGuide}>유도선</button>
        {!isOwnShip(t) && (
          <button type="button" className={`btn ${bloodhoundOn ? 'btn-on' : ''}`} onClick={onBloodhound}
            title="Bloodhound 추적: 내 위치 ↔ 이 표적 실시간 점선 추적선·방위(°/Mil)·거리·ETA">
            {bloodhoundOn ? 'Bloodhound 해제' : 'Bloodhound 추적'}
          </button>
        )}
        <button type="button" className={`btn ${tab === 'media' ? 'btn-on' : ''}`} onClick={() => setTab('media')}>
          📷 미디어 ({targetMedia.length})
        </button>
        {!isOwnShip(t) && <button type="button" className="btn" onClick={() => onRequest('isr')}>정찰 요청</button>}
        {!isOwnShip(t) && <button type="button" className="btn" onClick={() => onRequest('fires')}>화력 요청</button>}
        {!isOwnShip(t) && <button type="button" className="btn btn-on" onClick={onFire} title="화력요청(CFF)·수정사격·유도(IP/Lead)·LOS·통제구역">화력·유도</button>}
        <button type="button" className="btn" onClick={onShare}>교신망 공유</button>
        {!isOwnShip(t) && <button type="button" className="btn" onClick={onReport} title="오식별·격파·변화 등을 접촉 보고로 팀에 알립니다 (ATHENA 표적은 바꾸지 않음)">관측 보고</button>}
        {!isOwnShip(t) && (
          <button type="button" className="btn btn-danger-action" onClick={handleDeleteTarget} title="표적 삭제">
            🗑️ 삭제
          </button>
        )}
      </div>
      <p className="note">위협도·권고는 ATHENA 가 준 값만 표시합니다. 최근접 추정은 단말의 규칙 계산이며, 최종 결심은 지휘관이 합니다.</p>

      {/* 미디어 전체화면 라이트박스 팝업 */}
      {previewMedia && (
        <div className="media-lightbox-overlay" onClick={() => setPreviewMedia(null)}>
          <div className="media-lightbox-content" onClick={e => e.stopPropagation()}>
            <div className="media-lightbox-header">
              <span>{previewMedia.callsign || previewMedia.author_name} · {previewMedia.created_at ? mmss(parseTime(previewMedia.created_at), now) + ' 전' : ''}</span>
              <button type="button" className="btn-close" onClick={() => setPreviewMedia(null)}>✕</button>
            </div>
            <div className="media-lightbox-body">
              {previewMedia.data.file?.mime?.startsWith('video') ? (
                <AuthedVideo token={tac.token} url={previewMedia.data.file.url} controls autoPlay />
              ) : (
                <AuthedImage token={tac.token} url={previewMedia.data.file?.url} alt="현장 사진" />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
