import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { login, logoutRemote } from '../session';
import type { SessionInfo } from '../types';
import { activeSos } from '../core/tactical';
import { SCREENS, ScreenIcon, type ScreenKey } from '../ui/NavDial';
import { AdminProvider, loadAdmin, saveAdmin, useAdmin } from './data';
import { Alerts, EquipmentPage, Members, Orders, SosPage, Targets, Units } from './pages';
import { hhmmss, Icon, Readout } from './ui';

/**
 * ATHENA Mobile 관리자 대시보드 (PC 웹 브라우저 전용, 내부망).
 * 관리자(admin) 계정만 들어온다. 세션은 브라우저 탭을 닫으면 사라진다 (sessionStorage).
 *
 * 화면 전체 바탕은 ATAK(단말 앱)을 관리자 세션으로 띄운 것이다 (/?embed=admin).
 * 왼쪽 메뉴는 화면 출처(ATAK/관리자)가 아니라 하는 일로 묶는다. ATAK 화면은 바탕에 그대로 열리고,
 * 관리자 화면은 ATAK 상황도 위에 떠서 열린다. 겹치는 것은 하나만 둔다:
 *   - ATAK '팀'(팀원·제대 관리) → 조직의 인원·부대 (토큰·장비까지 다루는 관리자 화면)
 *   - 임무(ATAK, 검토·계획·승인 흐름)와 하달(관리자, 바로 승인 상태로 내려보냄)은 같은 묶음에 나란히
 */
type AdminKey = 'targets' | 'orders' | 'sos' | 'alerts' | 'units' | 'members' | 'equipment';
type PageKey = ScreenKey | AdminKey;
type NavItem = { k: PageKey; ko: string; full: string };
const NAV: { group: string; items: NavItem[] }[] = [
  { group: '작전', items: [
    { k: 'map', ko: '상황', full: '상황도 — 지도·표적·그리기' },
    { k: 'hud', ko: 'HUD', full: '전술 HUD — 카메라 시야에 드론 탐지 표적 겹쳐 보기' },
    { k: 'status', ko: '현황', full: '전투 현황 — 위협·아군·최근 상황' },
    { k: 'targets', ko: '표적', full: '표적 관리 — ATHENA 전체·모바일 표적 생성·수정' },
    { k: 'sos', ko: 'SOS', full: 'SOS·구조 — 구조 제대 지정' },
    { k: 'track', ko: '경로', full: '경로추적 — 대원 이동궤적·위치 기록(고도·속력·침로)' },
  ] },
  { group: '지휘', items: [
    { k: 'tasks', ko: '임무', full: '임무 — 검토·계획·승인·수행·결과' },
    { k: 'orders', ko: '하달', full: '작전명령 하달 — 제대에 바로 승인 상태로' },
    { k: 'radio', ko: '교신', full: '교신 — 교신망·메시지' },
    { k: 'alerts', ko: '알림', full: '긴급 알림 — 전체·제대에 경보 전송' },
  ] },
  { group: '조직', items: [
    { k: 'members', ko: '인원', full: '인원·토큰 — 사용자·권한·로그인 토큰' },
    { k: 'units', ko: '부대', full: '부대 편성 — 제대 구성' },
    { k: 'equipment', ko: '장비', full: '장비·이동수단' },
  ] },
  { group: '지원', items: [
    { k: 'weather', ko: '날씨', full: '해상·기상' },
    { k: 'ai', ko: '참모', full: 'AI 참모 — 상황 질의' },
  ] },
  { group: '시스템', items: [
    { k: 'sync', ko: '송수신', full: '송수신 — 보낼 함·동기화' },
    { k: 'settings', ko: '설정', full: '설정 — 계정·화면·오프라인 지도·ATHENA 연동·서버' },
  ] },
];
const isAtak = (p: PageKey): p is ScreenKey => SCREENS.some(s => s.key === p);

/** 1초마다 바뀌는 시계 */
function Clock() {
  const [t, setT] = useState(() => new Date());
  useEffect(() => { const id = window.setInterval(() => setT(new Date()), 1000); return () => window.clearInterval(id); }, []);
  return <>{hhmmss(t)}</>;
}

export default function AdminApp() {
  const [session, setSession] = useState<SessionInfo | null>(loadAdmin);
  const [page, setPage] = useState<PageKey>('map');
  const out = () => {
    if (session?.token) void logoutRemote(session.token);
    saveAdmin(null); setSession(null);
  };
  // ATAK(iframe)에서 로그아웃하면 대시보드도 로그아웃
  useEffect(() => {
    const on = (e: MessageEvent) => { if (e.origin === location.origin && e.data?.type === 'atak-logout') { saveAdmin(null); setSession(null); } };
    window.addEventListener('message', on);
    return () => window.removeEventListener('message', on);
  }, []);
  if (!session) return <AdminLogin onLogin={s => { saveAdmin(s); setSession(s); }} />;
  return (
    <AdminProvider session={session} onLogout={out} onFocus={() => setPage('map')} onEdit={() => setPage('targets')}>
      <Shell page={page} setPage={setPage} onLogout={out} />
    </AdminProvider>
  );
}

function Shell({ page, setPage, onLogout }: { page: PageKey; setPage(p: PageKey): void; onLogout(): void }) {
  const d = useAdmin();
  const os = Object.values(d.objects);
  const sos = os.filter(o => activeSos(o) && !o.data.rescue).length;
  const me = d.session.user;
  const frame = useRef<HTMLIFrameElement>(null);
  const atak = isAtak(page);
  const post = (msg: Record<string, unknown>) => frame.current?.contentWindow?.postMessage(msg, location.origin);
  // 처음 띄울 때의 화면 (그 뒤로는 메시지로 바꾸고 다시 읽지 않는다)
  const [firstScreen] = useState(() => (atak ? page : 'map'));

  // ATAK 화면 고르기 · 관리자 화면에서는 바탕을 상황도로
  useEffect(() => { post({ type: 'atak-screen', screen: atak ? page : 'map' }); }, [page]); // eslint-disable-line react-hooks/exhaustive-deps
  // 관리 화면의 '지도' 버튼: ATAK 상황도에서 그 위치를 보여 준다
  useEffect(() => { if (d.focusAt) post({ type: 'atak-focus', lon: d.focusAt.lon, lat: d.focusAt.lat }); }, [d.focusAt]); // eslint-disable-line react-hooks/exhaustive-deps
  // ATAK 안에서 화면이 바뀌면(닫기 등) 메뉴도 따라간다
  const pageRef = useRef(page);
  pageRef.current = page;
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.origin !== location.origin || e.data?.type !== 'atak-screen-changed') return;
      if (isAtak(pageRef.current) && pageRef.current !== e.data.screen) setPage(e.data.screen);
    };
    window.addEventListener('message', on);
    return () => window.removeEventListener('message', on);
  }, [setPage]);

  const navBtn = (k: PageKey, ko: string, full: string, icon: ReactNode) => (
    <button key={k} type="button" className={page === k ? 'on' : ''} aria-current={page === k ? 'page' : undefined} title={full} onClick={() => setPage(k)}>
      <span className="ad-nav-ic">{icon}</span>
      <span className="ad-nav-ko">{ko}</span>
      {k === 'sos' && sos > 0 && <b className="ad-badge">{sos}</b>}
    </button>
  );

  return (
    <div className={`ad-app ${atak ? 'on-atak' : 'on-page'}`}>
      {/* 화면 전체 바탕: ATAK. 한 번 띄워 두고 화면만 바꾼다 */}
      <div className="ad-stage">
        <iframe ref={frame} className="ad-atak-stage" src={`/?embed=admin&screen=${firstScreen}`} title="ATAK"
          allow="geolocation; clipboard-write; fullscreen" />
      </div>
      {!atak && <div className="ad-veil" aria-hidden />}
      <header className="ad-top">
        <div className="ad-logo" aria-hidden>{Icon.logo}</div>
        <div className="ad-brand"><b>ATAK <span>관리자</span></b><small>ATHENA TEAM AWARENESS KIT</small></div>
        <div className="ad-readouts">
          <Readout k="게이트웨이" tone={d.online ? 'ok' : 'bad'}>{d.online ? '연결' : '끊김'}</Readout>
          <Readout k="ATHENA" tone={d.athena?.connected ? 'ok' : 'warn'}>{d.athena?.connected ? '연동' : '미연동'}</Readout>
          {d.athena?.alert_level && <Readout k="경계" tone={d.athena.alert_level === 'RED' ? 'bad' : d.athena.alert_level === 'YELLOW' ? 'warn' : 'ok'}>{d.athena.alert_level}</Readout>}
          <Readout k="표적">{d.targets.length}</Readout>
          <Readout k="접속 단말">{d.positions.filter(p => Date.now() - p.t < 180_000).length}</Readout>
          <Readout k="시각"><Clock /></Readout>
        </div>
        {sos > 0 && <button type="button" className="ad-alarm" onClick={() => setPage('sos')}><i />미조치 SOS {sos}</button>}
        <span className="ad-grow" />
        <div className="ad-user">
          <b>{me.callsign || me.display_name}</b>
          <small>{me.username}</small>
        </div>
        <button type="button" className="ad-ibtn" title="로그아웃" aria-label="로그아웃" onClick={onLogout}>{Icon.logout}</button>
      </header>
      <nav className="ad-nav" aria-label="메뉴">
        {NAV.map((g, i) => (
          <div key={g.group} className="ad-nav-sec" role="group" aria-label={g.group}>
            {i > 0 && <i className="ad-nav-sep" aria-hidden />}
            <span className="ad-nav-group">{g.group}</span>
            {g.items.map(p => navBtn(p.k, p.ko, p.full, isAtak(p.k) ? <ScreenIcon k={p.k} /> : Icon[p.k as AdminKey]))}
          </div>
        ))}
      </nav>
      <main className="ad-main">
        {page === 'targets' && <Targets />}
        {page === 'orders' && <Orders />}
        {page === 'sos' && <SosPage />}
        {page === 'alerts' && <Alerts />}
        {page === 'units' && <Units />}
        {page === 'members' && <Members />}
        {page === 'equipment' && <EquipmentPage />}
      </main>
    </div>
  );
}

function AdminLogin({ onLogin }: { onLogin(s: SessionInfo): void }) {
  const [u, setU] = useState('');
  const [p, setP] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const s = await login(u.trim(), p);
      if (s.user.role !== 'admin') throw new Error('관리자 계정만 접속할 수 있습니다');
      onLogin(s);
    } catch (x) {
      setErr(x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ad-login">
      <form onSubmit={submit} className="ad-card">
        <div className="ad-login-head">
          <div className="ad-logo" aria-hidden>{Icon.logo}</div>
          <h1>ATAK <span>관리자 대시보드</span><small>ATHENA TEAM AWARENESS KIT</small></h1>
        </div>
        <label>아이디<input value={u} onChange={e => setU(e.target.value)} autoComplete="username" autoFocus required /></label>
        <label>비밀번호<input type="password" value={p} onChange={e => setP(e.target.value)} autoComplete="current-password" required /></label>
        {err && <p className="ad-err">{err}</p>}
        <button type="submit" className="ad-btn primary" disabled={busy}>{busy ? '확인 중…' : '접속'}</button>
        <p className="ad-dim">관리자 계정만 접속할 수 있습니다. 브라우저 탭을 닫으면 로그아웃됩니다.</p>
      </form>
    </div>
  );
}
