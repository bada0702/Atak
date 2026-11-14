import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useGateway, type Environment } from './athena';
import type { Reference } from './estimate';
import { age, distanceNm, useGeolocation } from './geo';
import MapView, { type LngLat, type MapHandle, type MapViewState } from './map/MapView';
import { setSymbols, type SymbolDef } from './map/ntds';
import MapScreen from './screens/MapScreen';
import { Briefing, Radio, Ship, Status, Tasks, Unmanned, type PageProps } from './screens/Pages';
import {
  BloodhoundBar,
  CreateHostileModal,
  DropPinModal,
  EmergencyBeaconOverlay,
  MediaCaptureModal,
  MediaViewerModal,
  MedevacModal,
  SupportModal,
  TakQuickbar,
  TeamModal,
  type MarkerPin,
  type MedevacReport,
  type SupportReport,
} from './screens/TakTools';
import { loadSession, refreshSession, saveSession } from './session';
import { isOwnShip, type MediaReport, type SessionInfo } from './types';
import Login from './ui/Login';
import NavDial, { type ScreenKey } from './ui/NavDial';
import { useLink } from './useLink';

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

function useViewport() {
  const [size, setSize] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => {
    const on = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return size;
}

export default function App() {
  const [session, setSession] = useState<SessionInfo | null>(loadSession);

  const signIn = (s: SessionInfo) => {
    saveSession(s);
    setSession(s);
  };
  const signOut = useCallback(() => {
    saveSession(null);
    setSession(null);
  }, []);

  // 시작할 때 서버에 세션 확인 (폐기된 토큰이면 로그인 화면으로)
  useEffect(() => {
    const s = loadSession();
    if (!s) return;
    refreshSession(s).then(fresh => (fresh ? signIn(fresh) : signOut()));
  }, [signOut]);

  if (!session) return <Login onLogin={signIn} />;
  return <Tactical key={session.token} session={session} onLogout={signOut} />;
}

type Follow = { kind: 'me' } | { kind: 'target'; id: string } | null;
const DIAL_W = 66;
const GAP = 6;

function Tactical({ session, onLogout }: { session: SessionInfo; onLogout(): void }) {
  const { targets, link, setProfile, sendGps } = useLink(session.token, onLogout);
  const geo = useGeolocation();
  const now = useNow();
  const vp = useViewport();
  const map = useRef<MapHandle>(null);
  const [screen, setScreen] = useState<ScreenKey>('map');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [follow, setFollow] = useState<Follow>(null);
  const [base, setBase] = useState<'vector' | 'sat'>('vector');
  const [view, setView] = useState<MapViewState>({ zoom: 7, bearing: 0, lat: 37.2 });
  const [measuring, setMeasuring] = useState(false);
  const [measure, setMeasure] = useState<LngLat[]>([]);

  // 스마트폰 GPS 아테나 육상표적 송신 상태 (기본 켜짐)
  const [gpsBeaconActive, setGpsBeaconActive] = useState(true);

  // ATAK 전술 도구 상태
  const [bloodhoundId, setBloodhoundId] = useState<string | null>(null);
  const [beaconActive, setBeaconActive] = useState(false);
  const [droppingPin, setDroppingPin] = useState(false);
  const [pendingPinPt, setPendingPinPt] = useState<LngLat | null>(null);
  const [markers, setMarkers] = useState<MarkerPin[]>([]);
  const [medevacOpen, setMedevacOpen] = useState(false);
  const [supportModalOpen, setSupportModalOpen] = useState(false);

  // 현장 미디어(사진/동영상) 및 적 표적 수동 등록/팀원 관리 상태
  const [droppingHostile, setDroppingHostile] = useState(false);
  const [pendingHostilePt, setPendingHostilePt] = useState<LngLat | null>(null);
  const [mediaReports, setMediaReports] = useState<MediaReport[]>([]);
  const [mediaCaptureOpen, setMediaCaptureOpen] = useState(false);
  const [viewingMedia, setViewingMedia] = useState<MediaReport | null>(null);
  const [teamModalOpen, setTeamModalOpen] = useState(false);

  // 오른쪽 상황 요약 창 접기/펼치기 상태 (기본 열림: false)
  const [asideCollapsed, setAsideCollapsed] = useState(false);

  const fetchMediaReports = useCallback(async () => {
    try {
      const res = await fetch('/api/media', {
        headers: { Authorization: `Bearer ${session.token}` },
      });
      if (res.ok) {
        const data = await res.json();
        setMediaReports(data.reports || []);
      }
    } catch { /* offline */ }
  }, [session.token]);

  useEffect(() => {
    fetchMediaReports();
  }, [fetchMediaReports]);

  const handleDeleteTarget = async (id: string) => {
    if (!window.confirm(`표적 [${id}]을(를) 격파·삭제하시겠습니까?\n이 조치는 전술 네트워크 및 아테나 본체 전체에 반영됩니다.`)) return;
    try {
      const res = await fetch(`/api/targets/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session.token}` },
      });
      if (res.ok) {
        if (selectedId === id) setSelectedId(null);
        if (bloodhoundId === id) setBloodhoundId(null);
        if (follow?.kind === 'target' && follow.id === id) setFollow(null);
      } else {
        const err = await res.json().catch(() => ({}));
        alert(`표적 삭제 실패: ${err.detail || res.statusText}`);
      }
    } catch (e: any) {
      alert(`네트워크 통신 오류: ${e.message}`);
    }
  };

  const handleDeleteMedia = async (id: string) => {
    try {
      const res = await fetch(`/api/media/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session.token}` },
      });
      if (res.ok) {
        setViewingMedia(null);
        fetchMediaReports();
      }
    } catch { /* offline */ }
  };

  // 스마트폰 GPS 신호를 표적으로 만들어 아테나에 육상표적으로 실시간 송신
  const lastSentRef = useRef<number>(0);
  useEffect(() => {
    if (!gpsBeaconActive || !geo.fix) return;
    const nowTs = Date.now();
    if (nowTs - lastSentRef.current < 2500) return;
    lastSentRef.current = nowTs;

    const payload = {
      lat: geo.fix.lat,
      lon: geo.fix.lon,
      heading: geo.fix.heading,
      speed: geo.fix.speed,
      altitude: 0,
      accuracy: geo.fix.accuracy,
    };

    // 1) WebSocket 실시간 전송 (게이트웨이 delta)
    sendGps(payload);

    // 2) HTTP 전송 (아테나 본체 및 DB 직접 연동 보장)
    fetch('/api/me/gps', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify(payload),
    }).catch(() => { /* offline fallback */ });
  }, [geo.fix, gpsBeaconActive, sendGps, session.token]);

  // 주기적 전송 타이머 (정지 상태에서도 5초마다 위치 갱신)
  useEffect(() => {
    if (!gpsBeaconActive || !geo.fix) return;
    const interval = window.setInterval(() => {
      const payload = {
        lat: geo.fix!.lat,
        lon: geo.fix!.lon,
        heading: geo.fix!.heading,
        speed: geo.fix!.speed,
        altitude: 0,
        accuracy: geo.fix!.accuracy,
      };
      sendGps(payload);
      fetch('/api/me/gps', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify(payload),
      }).catch(() => { /* offline */ });
    }, 5000);
    return () => window.clearInterval(interval);
  }, [geo.fix, gpsBeaconActive, sendGps, session.token]);

  const envRes = useGateway<Environment>('/api/athena/environment', session.token, link.profile, 60_000);
  // ATHENA 표적 부호 정의(사용자 정의 포함) — 지도·목록 심볼을 ATHENA 와 같게 그린다
  const symRes = useGateway<{ symbols: SymbolDef[] }>('/api/athena/symbols', session.token, link.profile, 300_000);
  const [symbolsVersion, setSymbolsVersion] = useState(0);
  useEffect(() => {
    if (!symRes.data?.symbols?.length) return;
    setSymbols(symRes.data.symbols);
    setSymbolsVersion(v => v + 1);
  }, [symRes.data]);
  const wx = envRes.data ? (envRes.data.points.find(pt => pt.kind === 'own') || envRes.data.points[0])?.env ?? null : null;

  const list = useMemo(() => Object.values(targets), [targets]);
  const own = list.find(isOwnShip);
  const selected = selectedId ? targets[selectedId] ?? null : null;

  // 추정의 기준: 단말 GPS 가 있으면 내 위치, 없으면 ATHENA 자함
  const reference: Reference | null = geo.fix
    ? { lat: geo.fix.lat, lon: geo.fix.lon, speed: (geo.fix.speed ?? 0) * 1.94384, heading: geo.fix.heading ?? 0, label: '내 위치' }
    : own ? { lat: own.latitude, lon: own.longitude, speed: own.speed ?? 0, heading: own.heading ?? 0, label: '자함' } : null;

  // 처음 한 번: 작전구역이 없으면 기준 위치(내 위치·자함)와 그 주변 200NM 안의 표적이 모두 보이게 맞춘다
  const centered = useRef(false);
  useEffect(() => {
    if (centered.current || session.ao || !list.length) return;
    const ref = reference;
    const near = list.filter(t => !ref || distanceNm(ref.lat, ref.lon, t.latitude, t.longitude) <= 200);
    const pts: [number, number][] = near.map(t => [t.longitude, t.latitude]);
    if (ref) pts.push([ref.lon, ref.lat]);
    map.current?.fitPoints(pts);
    centered.current = true;
  }, [list, reference, session.ao]);

  // 추적 고정: 대상이 움직이면 지도도 따라간다
  const followTarget = follow?.kind === 'target' ? targets[follow.id] : undefined;
  useEffect(() => {
    if (followTarget) map.current?.easeTo(followTarget.longitude, followTarget.latitude);
  }, [followTarget?.latitude, followTarget?.longitude]);
  useEffect(() => {
    if (follow?.kind === 'me' && geo.fix) map.current?.easeTo(geo.fix.lon, geo.fix.lat);
  }, [follow, geo.fix]);

  const select = (id: string | null) => {
    setSelectedId(id);
    if (id) setAsideCollapsed(false); // 표적을 선택하면 상세 정보가 보이도록 자동으로 펼친다
    if (follow?.kind === 'target' && follow.id !== id) setFollow(null);
    const t = id ? targets[id] : null;
    if (t) map.current?.easeTo(t.longitude, t.latitude);
  };
  const showTarget = (id: string) => {
    setScreen('map');
    setAsideCollapsed(false);
    const t = targets[id];
    setSelectedId(id);
    if (t) map.current?.flyTo(t.longitude, t.latitude, Math.max(view.zoom, 9));
  };

  // 지도 가운데를 패널에 가리지 않는 영역으로 맞춘다
  const portrait = vp.h > vp.w;
  const asideW = Math.min(360, Math.max(270, vp.w * 0.336));
  const padding = screen !== 'map'
    ? { left: DIAL_W, right: 0, top: 0, bottom: 0 }
    : asideCollapsed
      ? { left: DIAL_W + (portrait ? 0 : 20), right: portrait ? 0 : 56, top: 90, bottom: portrait ? 20 : 0 }
      : portrait
        ? { left: DIAL_W, right: 0, top: 90, bottom: Math.round(vp.h * 0.46) }
        : { left: DIAL_W + 60, right: asideW + GAP * 2, top: 90, bottom: 0 };

  const pageProps: PageProps = {
    session, targets: list, geo, link, now, onProfile: setProfile, onLogout, onShowTarget: showTarget,
  };

  const bloodhoundTarget = bloodhoundId ? targets[bloodhoundId] : null;
  const bloodhoundLine: [LngLat, LngLat] | null = bloodhoundTarget && reference
    ? [[reference.lon, reference.lat], [bloodhoundTarget.longitude, bloodhoundTarget.latitude]]
    : null;

  return (
    <div className={`app ${asideCollapsed ? 'aside-collapsed' : ''}`}>
      <MapView ref={map} token={session.token} targets={list} me={geo.fix} ao={session.ao} selectedId={selectedId}
        base={base} padding={padding} measuring={measuring} measure={measure} symbolsVersion={symbolsVersion}
        bloodhoundLine={bloodhoundLine} markers={markers} mediaReports={mediaReports}
        droppingPin={droppingPin} droppingHostile={droppingHostile}
        onSelect={select} onUserMove={() => setFollow(null)} onView={setView}
        onMeasurePoint={pt => setMeasure(m => (m.length >= 2 ? [pt] : [...m, pt]))}
        onDropPinClick={pt => { setPendingPinPt(pt); setDroppingPin(false); }}
        onDropHostileClick={pt => { setPendingHostilePt(pt); setDroppingHostile(false); }}
        onMediaClick={rep => setViewingMedia(rep)} />
      <div className="map-grid" aria-hidden />
      {screen !== 'map' && <div className="page-veil" />}

      {/* ATAK 비상 비콘 오버레이 */}
      <EmergencyBeaconOverlay active={beaconActive} geo={geo} onDeactivate={() => setBeaconActive(false)} />

      {/* ATAK 블러드하운드 인터셉트 HUD 바 */}
      {bloodhoundTarget && (
        <BloodhoundBar target={bloodhoundTarget} reference={reference} onClose={() => setBloodhoundId(null)} />
      )}

      {/* 핀 드롭 모달 */}
      {pendingPinPt && (
        <DropPinModal
          lat={pendingPinPt[1]}
          lon={pendingPinPt[0]}
          onClose={() => setPendingPinPt(null)}
          onAdd={pin => { setMarkers(m => [...m, pin]); setPendingPinPt(null); }}
        />
      )}

      {/* 적 표적 수동 등록 모달 */}
      {pendingHostilePt && (
        <CreateHostileModal
          lat={pendingHostilePt[1]}
          lon={pendingHostilePt[0]}
          token={session.token}
          onClose={() => setPendingHostilePt(null)}
          onCreated={() => setPendingHostilePt(null)}
        />
      )}

      {/* 스마트폰 현장 사진/동영상 촬영 모달 */}
      {mediaCaptureOpen && (
        <MediaCaptureModal
          token={session.token}
          geo={geo}
          onClose={() => setMediaCaptureOpen(false)}
          onUploaded={() => {
            setMediaCaptureOpen(false);
            fetchMediaReports();
          }}
        />
      )}

      {/* 현장 미디어 상세 뷰어 모달 */}
      {viewingMedia && (
        <MediaViewerModal
          report={viewingMedia}
          token={session.token}
          onClose={() => setViewingMedia(null)}
          onDeleted={handleDeleteMedia}
        />
      )}

      {/* 팀원 편성 및 관리 모달 */}
      {teamModalOpen && (
        <TeamModal
          token={session.token}
          currentUserId={session.user.id}
          onClose={() => setTeamModalOpen(false)}
        />
      )}

      {/* 9-Line MEDEVAC 모달 */}
      {medevacOpen && (
        <MedevacModal
          geo={geo}
          onClose={() => setMedevacOpen(false)}
          onSubmit={(rep: MedevacReport) => {
            alert(`[9-Line MEDEVAC 전송 완료]\n위치: ${rep.line1_location}\n우선순위: ${rep.line3_precedence}`);
            setMedevacOpen(false);
          }}
        />
      )}

      {/* 전술 지원 요청 모달 (지원인력, 드론, 폭격기, 보급) */}
      {supportModalOpen && (
        <SupportModal
          geo={geo}
          target={selected}
          callsign={session.user.callsign}
          onClose={() => setSupportModalOpen(false)}
          onSubmit={(rep: SupportReport) => {
            if (rep.lat != null && rep.lon != null) {
              const pinType: 'rp' | 'poi' | 'danger' | 'lz' =
                rep.category === 'personnel' ? 'rp' :
                rep.category === 'drone' ? 'poi' :
                rep.category === 'bomber' ? 'danger' : 'lz';

              const newPin: MarkerPin = {
                id: rep.id,
                lat: rep.lat,
                lon: rep.lon,
                label: `[${rep.categoryName}] ${rep.subType.split('(')[0].trim()}`,
                type: pinType,
                createdAt: rep.createdAt,
              };
              setMarkers(m => [...m, newPin]);
            }

            alert(
              `[전술 지원 요청 타전 완료]\n` +
              `■ 구분: [${rep.categoryName}] ${rep.subType}\n` +
              `■ 우선순위: ${rep.priority}\n` +
              `■ 지원 지점: ${rep.location}\n` +
              `■ 무전/호출: ${rep.callsign}\n` +
              (rep.remarks ? `■ 요청사항: ${rep.remarks}\n` : '') +
              `\n사령부 C2 통제소 및 지원부대에 전술 데이터가 전송되었으며 지도에 마커가 등록되었습니다.`
            );
            setSupportModalOpen(false);
          }}
        />
      )}

      <NavDial active={screen} onChange={k => { setScreen(k); setMeasuring(false); }} />

      {/* ATAK 상단 전술 메뉴바 (지도 제어: 확대/축소/위성/측정/내위치 + 전술 기능: 추적/적등록/카메라/마킹/팀원/지원요청/구호/비콘) */}
      {screen === 'map' && (
        <div className="tak-topbar">
          <TakQuickbar
            base={base}
            measuring={measuring}
            followingMe={follow?.kind === 'me'}
            canLocate={!!geo.fix || !!own}
            onZoomIn={() => map.current?.zoomBy(1)}
            onZoomOut={() => map.current?.zoomBy(-1)}
            onToggleBase={() => setBase(b => (b === 'sat' ? 'vector' : 'sat'))}
            onToggleMeasure={() => { setMeasuring(m => !m); setMeasure([]); }}
            onLocate={() => {
              if (geo.fix) {
                setFollow({ kind: 'me' });
                map.current?.flyTo(geo.fix.lon, geo.fix.lat, 12);
              } else if (own) {
                map.current?.flyTo(own.longitude, own.latitude, 10);
              }
            }}
            hasTarget={!!selectedId}
            bloodhoundOn={bloodhoundId === selectedId && !!selectedId}
            beaconOn={beaconActive}
            droppingPin={droppingPin}
            droppingHostile={droppingHostile}
            onToggleBloodhound={() => {
              if (bloodhoundId === selectedId) setBloodhoundId(null);
              else if (selectedId) setBloodhoundId(selectedId);
            }}
            onToggleBeacon={() => setBeaconActive(b => !b)}
            onToggleDropPin={() => { setDroppingPin(d => !d); setDroppingHostile(false); }}
            onToggleDropHostile={() => { setDroppingHostile(h => !h); setDroppingPin(false); }}
            onOpenMediaCapture={() => setMediaCaptureOpen(true)}
            onOpenTeamModal={() => setTeamModalOpen(true)}
            onOpenSupportModal={() => setSupportModalOpen(true)}
            onOpenMedevac={() => setMedevacOpen(true)}
          />
        </div>
      )}

      {screen === 'map' && (
        <MapScreen session={session} targets={list} geo={geo} link={link} now={now} view={view} base={base}
          followingMe={follow?.kind === 'me'} measuring={measuring} measure={measure} wx={wx}
          selected={selected} followingTarget={follow?.kind === 'target' && follow.id === selectedId}
          reference={reference}
          gpsBeaconActive={gpsBeaconActive}
          onToggleGpsBeacon={() => setGpsBeaconActive(a => !a)}
          controls={{
            zoomBy: d => map.current?.zoomBy(d),
            resetNorth: () => map.current?.resetNorth(),
            locate: () => {
              if (geo.fix) {
                setFollow({ kind: 'me' });
                map.current?.flyTo(geo.fix.lon, geo.fix.lat, 12);
              } else if (own) map.current?.flyTo(own.longitude, own.latitude, 10);
            },
            toggleBase: () => setBase(b => (b === 'sat' ? 'vector' : 'sat')),
            toggleMeasure: () => { setMeasuring(m => !m); setMeasure([]); },
          }}
          onSelect={select}
          onFollowTarget={() => selected && setFollow(f => (f?.kind === 'target' && f.id === selected.id ? null : { kind: 'target', id: selected.id }))}
          onOpenStatus={() => setScreen('status')}
          onProfile={setProfile} onLogout={onLogout}
          onDeleteTarget={handleDeleteTarget}
          asideCollapsed={asideCollapsed}
          onToggleAside={() => setAsideCollapsed(c => !c)} />
      )}
      {screen === 'brief' && <Briefing {...pageProps} />}
      {screen === 'tasks' && <Tasks {...pageProps} />}
      {screen === 'status' && <Status {...pageProps} />}
      {screen === 'radio' && <Radio {...pageProps} />}
      {screen === 'uxv' && <Unmanned {...pageProps} />}
      {screen === 'ship' && <Ship {...pageProps} />}

      {!link.online && (
        <div className="offline-banner" role="status">
          통신 두절 · 재연결 중{link.lastMessageAt ? ` · ${age(link.lastMessageAt, now)} 전 정보 표시 중` : ''}
        </div>
      )}
    </div>
  );
}
