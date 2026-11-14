import { useEffect, useState, type ReactNode } from 'react';
import { dm, dms, mgrs, pad3, type GeoState } from '../geo';
import type { LinkState, Profile } from '../types';

const ALERT: Record<string, { ko: string; tone: string }> = {
  RED: { ko: '긴급', tone: 'bad' }, CRITICAL: { ko: '긴급', tone: 'bad' },
  YELLOW: { ko: '경계', tone: 'warn' }, CAUTION: { ko: '경계', tone: 'warn' },
  GREEN: { ko: '평시', tone: 'ok' }, STABLE: { ko: '평시', tone: 'ok' },
};

function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

interface Props {
  geo: GeoState;
  now: number;
  link: LinkState;
  onProfile(p: Profile): void;
  onLogout(): void;
  gpsBeaconActive?: boolean;
  onToggleGpsBeacon?(): void;
  /** 화면 머리말 (예: OPORD · 작전 브리핑) — 없으면 상황도의 위치 막대 */
  eyebrow?: string;
  title?: string;
  sub?: ReactNode;
  className?: string;
}

/** 시안 상단 막대: [구분 · 제목 · 부제] GPS · HDG · 좌표 · 시각 + 통신 상태 */
export default function StatusBar({
  geo, now, link, onProfile, onLogout, gpsBeaconActive = true, onToggleGpsBeacon,
  eyebrow, title, sub, className = '',
}: Props) {
  const [open, setOpen] = useState(false);
  const [coordFmt, setCoordFmt] = useState<'dm' | 'dms' | 'mgrs'>('mgrs');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [installGuideOpen, setInstallGuideOpen] = useState(false);

  // PWA 독립형(Standalone) 모드로 실행 중인지 확인
  const isStandalone = typeof window !== 'undefined' && (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as any).standalone === true
  );

  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(!!(document.fullscreenElement || (document as any).webkitFullscreenElement));
    };
    handleFsChange();
    document.addEventListener('fullscreenchange', handleFsChange);
    document.addEventListener('webkitfullscreenchange', handleFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFsChange);
      document.removeEventListener('webkitfullscreenchange', handleFsChange);
    };
  }, []);

  const toggleFullscreen = async () => {
    try {
      const isFs = !!(document.fullscreenElement || (document as any).webkitFullscreenElement);
      if (!isFs) {
        const el = document.documentElement as any;
        if (el.requestFullscreen) {
          await el.requestFullscreen();
        } else if (el.webkitRequestFullscreen) {
          await el.webkitRequestFullscreen();
        }
        setIsFullscreen(true);
      } else {
        const doc = document as any;
        if (doc.exitFullscreen) {
          await doc.exitFullscreen();
        } else if (doc.webkitExitFullscreen) {
          await doc.webkitExitFullscreen();
        }
        setIsFullscreen(false);
      }
    } catch {
      // 브라우저에서 Fullscreen API를 제한하는 경우(예: iOS Safari) PWA 설치 안내 오픈
      setInstallGuideOpen(true);
    }
  };
  const fix = geo.fix;
  const d = new Date(now);
  const clock = [d.getHours(), d.getMinutes(), d.getSeconds()].map(v => String(v).padStart(2, '0')).join(':');
  const alert = link.alertLevel ? ALERT[link.alertLevel] : null;
  const tone = !link.online ? 'bad' : link.athena === false ? 'warn' : 'ok';

  const formatCoord = () => {
    if (!fix) return geo.error || '위치 확인 중';
    if (coordFmt === 'mgrs') return `MGRS ${mgrs(fix.lat, fix.lon)}`;
    if (coordFmt === 'dms') return `${dms(fix.lat, true)} ${dms(fix.lon, false)}`;
    return `${dm(fix.lat, true)} ${dm(fix.lon, false)}`;
  };

  const nextCoordFmt = () => {
    setCoordFmt(f => (f === 'mgrs' ? 'dms' : f === 'dms' ? 'dm' : 'mgrs'));
  };

  return (
    <header className={`statusbar glass ${className}`}>
      {title && (
        <div className="sb-title">
          {eyebrow && <span className="sb-eyebrow">{eyebrow}</span>}
          <span className="sb-name">{title}</span>
          {sub && <span className="sb-sub">{sub}</span>}
        </div>
      )}
      <span className={`gps-chip ${fix ? (fix.accuracy <= 20 ? 'ok' : 'warn') : 'bad'}`} title={geo.error || undefined}>
        <i />GPS <span className="mono">{fix ? `±${Math.round(fix.accuracy)}m` : '—'}</span>
      </span>
      {onToggleGpsBeacon && (
        <button
          type="button"
          className={`sb-beacon-btn ${gpsBeaconActive ? 'active' : 'paused'}`}
          onClick={onToggleGpsBeacon}
          title={gpsBeaconActive ? '스마트폰 GPS 신호를 아테나 육상표적으로 실시간 송신 중' : '육상표적 송신 일시정지됨 (클릭 시 켜짐)'}
        >
          <span className="beacon-dot" />
          <span className="beacon-lbl">{gpsBeaconActive ? '📡 아테나 육상표적' : '⏸ 송신 정지'}</span>
        </button>
      )}
      <span className="sb-hdg mono"><small>HDG </small>{fix?.heading != null ? `${pad3(fix.heading)}°` : '---°'}</span>
      <button type="button" className="sb-coord-btn mono" onClick={nextCoordFmt} title="좌표 형식 변경 (MGRS / DMS / DM)">
        {formatCoord()}
      </button>
      <span className="sb-clock mono">{clock}</span>

      {/* 전체화면 토글 버튼 */}
      <button
        type="button"
        className={`sb-fullscreen-btn ${isFullscreen ? 'active' : ''}`}
        onClick={toggleFullscreen}
        title={isFullscreen ? '전체화면 종료' : '전체화면 모드 (브라우저 주소창 숨기기)'}
        aria-label="전체화면 모드"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
          {isFullscreen ? (
            <path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3" />
          ) : (
            <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
          )}
        </svg>
        <span className="fs-lbl">{isFullscreen ? '축소' : '전체화면'}</span>
      </button>

      {/* 브라우저 접속 시 주소창 제거 / 홈화면 추가 안내 칩 */}
      {!isStandalone && (
        <button
          type="button"
          className="sb-install-chip"
          onClick={() => setInstallGuideOpen(true)}
          title="웹 주소창 없이 ATAK 전용 앱처럼 전체화면으로 실행하는 방법"
        >
          <span>📲 주소창 숨기기</span>
        </button>
      )}

      <div className="link-wrap">
        <button type="button" className={`link-chip ${tone}`} onClick={() => setOpen(o => !o)} aria-expanded={open}
          aria-label="통신 상태">
          <i />{link.profile === 'sat' ? 'SAT' : 'LTE'}
          {alert && <b className={`alert ${alert.tone}`}>{alert.ko}</b>}
        </button>
        {open && (
          <div className="link-pop" role="dialog" aria-label="통신 상태">
            <div className="pop-title">통신 프로파일</div>
            <div className="segmented">
              {(['lte', 'sat'] as Profile[]).map(p => (
                <button key={p} type="button" className={link.profile === p ? 'on' : ''} onClick={() => onProfile(p)}>
                  {p === 'lte' ? 'LTE · 1초' : '위성 · 5초'}
                </button>
              ))}
            </div>
            <p className="small muted">위성망은 표적 변경분을 5초씩 묶어 받고, 다른 정보도 덜 자주 받아 데이터를 줄입니다.</p>
            <dl className="kv">
              <dt>게이트웨이</dt><dd className={link.online ? 'ok' : 'bad'}>{link.online ? '연결됨' : '끊김 · 재연결 중'}</dd>
              <dt>ATHENA 본체</dt><dd className={link.athena ? 'ok' : link.athena === false ? 'warn' : ''}>{link.athena == null ? '-' : link.athena ? '연결됨' : '끊김'}</dd>
              <dt>ATHENA 경보</dt><dd className={alert?.tone}>{alert ? `${alert.ko} (${link.alertLevel})` : '-'}</dd>
              <dt>이번 접속 수신량</dt><dd className="mono">≈ {formatBytes(link.bytes)}</dd>
            </dl>
            <button type="button" className="btn" onClick={onLogout}>로그아웃</button>
          </div>
        )}
      </div>

      {/* 주소창 제거 및 홈 화면 추가 안내 모달 */}
      {installGuideOpen && (
        <div className="modal-veil" onClick={() => setInstallGuideOpen(false)}>
          <div className="modal-card glass install-guide-card" onClick={e => e.stopPropagation()}>
            <div className="modal-head">
              <span className="eyebrow ok">FULLSCREEN PWA GUIDE</span>
              <div className="modal-title">브라우저 주소창 완전히 없애는 방법</div>
              <button type="button" className="modal-close" onClick={() => setInstallGuideOpen(false)}>✕</button>
            </div>
            <div className="install-guide-body">
              <div className="guide-intro">
                웹브라우저로 접속 시 상단 주소창과 하단 바 때문에 지도가 좁아 보입니다.<br />
                스마트폰 브라우저에서 <b>[홈 화면에 추가]</b>를 하시면 <b>주소창이 100% 완전히 사라지고</b> 진짜 ATAK 단말기처럼 <b>전체 화면 전용 앱</b>으로 작동합니다!
              </div>

              <div className="guide-platform">
                <div className="guide-title">
                  <span className="guide-badge">안드로이드</span> Chrome / 삼성 인터넷
                </div>
                <ol className="guide-steps">
                  <li>브라우저 우측 상단 <b>더보기 메뉴(⋮)</b> 또는 우측 하단 <b>(≡)</b> 터치</li>
                  <li>메뉴에서 <b>[홈 화면에 추가]</b> 또는 <b>[앱 설치]</b> 선택</li>
                  <li>스마트폰 바탕화면에 생성된 <b>'ATHENA' 아이콘</b>을 눌러 실행</li>
                </ol>
              </div>

              <div className="guide-platform">
                <div className="guide-title">
                  <span className="guide-badge ios">아이폰 / 아이패드</span> Safari
                </div>
                <ol className="guide-steps">
                  <li>사파리 하단 중앙의 <b>공유 버튼 (네모에 위쪽 화살표 [↑])</b> 터치</li>
                  <li>메뉴 스크롤을 내려 <b>[홈 화면에 추가]</b> 선택 후 추가</li>
                  <li>홈 화면의 <b>'ATHENA'</b> 아이콘으로 실행 시 주소창이 사라집니다.</li>
                </ol>
              </div>

              <div className="guide-quick">
                <button
                  type="button"
                  className="btn-fullscreen-now"
                  onClick={() => {
                    toggleFullscreen();
                    setInstallGuideOpen(false);
                  }}
                >
                  ⛶ 지금 바로 전체화면 켜기
                </button>
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn btn-primary" onClick={() => setInstallGuideOpen(false)}>확인</button>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
