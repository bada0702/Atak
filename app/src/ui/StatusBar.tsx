import { useEffect, useState, type ReactNode } from 'react';
import { useTac, type Theme } from '../core/tactical';
import { dm, dms, mgrs, pad3 } from '../geo';
import type { Profile } from '../types';
import { ROLE_KO } from '../types';
import { Seg } from './Sheet';

const ALERT: Record<string, { ko: string; tone: string }> = {
  RED: { ko: '긴급', tone: 'bad' }, CRITICAL: { ko: '긴급', tone: 'bad' },
  YELLOW: { ko: '경계', tone: 'warn' }, CAUTION: { ko: '경계', tone: 'warn' },
  GREEN: { ko: '평시', tone: 'ok' }, STABLE: { ko: '평시', tone: 'ok' },
};
const COORD_KEY = 'athena_mobile_coord';

function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/** 상단 상태 캡슐: [제목] GPS · 위치 공유 · 방위 · 좌표 · 시각 · 보낼 함 · 통신 */
export default function StatusBar({
  eyebrow,
  title,
  sub,
  className = '',
  onClose,
}: {
  eyebrow?: string;
  title?: string;
  sub?: ReactNode;
  className?: string;
  onClose?: () => void;
}) {
  const tac = useTac();
  const { geo, now, link, ctl, outbox } = tac;
  const [open, setOpen] = useState(false);
  const [coordFmt, setCoordFmt] = useState<'dm' | 'dms' | 'mgrs'>(() => {
    try { return (localStorage.getItem(COORD_KEY) as 'dm' | 'dms' | 'mgrs') || 'mgrs'; } catch { return 'mgrs'; }
  });
  useEffect(() => { try { localStorage.setItem(COORD_KEY, coordFmt); } catch { /* 무시 */ } }, [coordFmt]);

  const fix = geo.fix;
  const d = new Date(now);
  const p2 = (v: number) => String(v).padStart(2, '0');
  // 2026/11/14 18:10:11
  // 날짜는 따로 감싸 좁은 화면에서 숨길 수 있게 한다
  const date = `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())} `;
  const clock = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  const alert = link.alertLevel ? ALERT[link.alertLevel] : null;
  const tone = !link.online ? 'bad' : link.athena === false ? 'warn' : 'ok';
  const pending = outbox.pending.length;

  const coord = !fix ? (geo.error || '위치 확인 중')
    : coordFmt === 'mgrs' ? mgrs(fix.lat, fix.lon)
      : coordFmt === 'dms' ? `${dms(fix.lat, true)} ${dms(fix.lon, false)}` : `${dm(fix.lat, true)} ${dm(fix.lon, false)}`;

  const fullscreen = async () => {
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
      else await document.exitFullscreen();
    } catch {
      tac.toast('이 브라우저는 전체화면을 막습니다. 홈 화면에 추가해 앱처럼 실행하세요', 'warn', 5000);
    }
  };

  return (
    <header className={`statusbar lg ${className}`}>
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
      <button type="button" className={`share-chip ${ctl.sharing ? 'on' : 'off'}`} onClick={() => ctl.setSharing(!ctl.sharing)}
        title={ctl.sharing ? '내 위치를 팀에 보고 중 (눌러서 끄기)' : '위치 보고 꺼짐 (눌러서 켜기)'}>
        <i />{ctl.sharing ? '위치 공유' : '공유 끔'}
      </button>
      {!title && <span className="sb-hdg mono"><small>HDG </small>{fix?.heading != null ? `${pad3(fix.heading)}°` : '---°'}</span>}
      {!title && (
        <button type="button" className="sb-coord-btn mono" onClick={() => setCoordFmt(f => (f === 'mgrs' ? 'dms' : f === 'dms' ? 'dm' : 'mgrs'))}
          title="좌표 형식 바꾸기 (MGRS · 도분초 · 도분)">{coord}</button>
      )}
      <span className="sb-clock mono"><span className="sb-date">{date}</span>{clock}</span>
      {pending > 0 && (
        <button type="button" className="outbox-chip" onClick={() => setOpen(true)} title="보내지 못한 보고">
          보낼 함 <b className="mono">{pending}</b>
        </button>
      )}

      <div className="link-wrap">
        <button type="button" className={`link-chip ${tone}`} onClick={() => setOpen(o => !o)} aria-expanded={open} aria-label="통신·설정">
          <i />{link.profile === 'sat' ? 'SAT' : 'LTE'}
          {alert && <b className={`alert ${alert.tone}`}>{alert.ko}</b>}
        </button>
        {open && (
          <div className="link-pop lg" role="dialog" aria-label="통신·설정">
            <div className="pop-title">{tac.session.user.callsign || tac.session.user.display_name} · {ROLE_KO[tac.session.user.role] || tac.session.user.role} · {tac.session.unit?.name}</div>
            <div className="pop-sub">통신 프로파일</div>
            <Seg value={link.profile} onChange={(p: Profile) => ctl.setProfile(p)}
              options={[{ v: 'lte', label: 'LTE · 1초' }, { v: 'sat', label: '위성 · 5초' }]} />
            <div className="pop-sub">화면</div>
            <Seg value={ctl.theme} onChange={(t: Theme) => ctl.setTheme(t)}
              options={[{ v: 'day', label: '주간' }, { v: 'dusk', label: '기본' }, { v: 'night', label: '야간(적색)' }]} />
            <dl className="kv">
              <dt>게이트웨이</dt><dd className={link.online ? 'ok' : 'bad'}>{link.online ? '연결됨' : '끊김 · 재연결 중'}</dd>
              <dt>ATHENA 본체</dt><dd className={link.athena ? 'ok' : link.athena === false ? 'warn' : ''}>{link.athena == null ? '-' : link.athena ? '연결됨' : '끊김'}</dd>
              <dt>ATHENA 경보</dt><dd className={alert?.tone}>{alert ? `${alert.ko} (${link.alertLevel})` : '-'}</dd>
              <dt>이번 접속 수신량</dt><dd className="mono">≈ {formatBytes(link.bytes)}</dd>
            </dl>
            {pending > 0 && (
              <>
                <div className="pop-sub">보낼 함 {pending}건 · 연결되면 자동으로 보냅니다</div>
                <ul className="outbox-list">
                  {outbox.pending.map(e => (
                    <li key={e.key}>
                      <span>{e.label}</span>
                      <span className="muted mono">{e.tries ? `재시도 ${e.tries}` : '대기'}</span>
                      <button type="button" className="btn btn-ghost" onClick={() => outbox.discard(e.key)}>버리기</button>
                    </li>
                  ))}
                </ul>
                <button type="button" className="btn" onClick={() => outbox.flush()}>지금 다시 보내기</button>
              </>
            )}
            <button type="button" className="btn" disabled={!link.online || ctl.syncing} onClick={() => ctl.resync()}>
              {ctl.syncing ? '서버에서 받는 중…' : '표적·공유 객체 다시 받기'}
            </button>
            <div className="pop-row">
              <button type="button" className="btn" onClick={fullscreen}>전체화면</button>
              <button type="button" className="btn" onClick={ctl.logout}>로그아웃</button>
            </div>
          </div>
        )}
      </div>

      {onClose && (
        <button
          type="button"
          className="sb-close-btn"
          onClick={onClose}
          aria-label="닫기 (상황도로 돌아가기)"
          title="상황도로 돌아가기"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      )}
    </header>
  );
}
