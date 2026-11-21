/**
 * 관리자 화면 공통 아이콘·조각 (모던·심플, 리퀴드 글래스 스타일).
 * 아이콘은 24칸 선 그림으로, 글자색(currentColor)을 따른다.
 */
import type { ReactNode } from 'react';

const p = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };

export const Icon = {
  logo: <svg {...p} strokeWidth={2}><path d="M12 2.5l8 4.6v9.8l-8 4.6-8-4.6V7.1z" /><path d="M12 7.5l4 9h-8z" /></svg>,
  situation: <svg {...p}><rect x="3" y="3" width="7.5" height="7.5" rx="1.6" /><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.6" /><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.6" /><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.6" /></svg>,
  atak: <svg {...p}><path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z" /><path d="M9 3v15M15 6v15" /></svg>,
  targets: <svg {...p}><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3.5" /><path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4" /></svg>,
  orders: <svg {...p}><rect x="5" y="3.5" width="14" height="17.5" rx="2" /><path d="M9 3.5V2.5h6v1M8.5 9h7M8.5 13h7M8.5 17h4" /></svg>,
  sos: <svg {...p}><path d="M12 3l9.5 16.5h-19z" /><path d="M12 9.5v4.5M12 17v.5" /></svg>,
  alerts: <svg {...p}><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" /><path d="M10 20.5a2 2 0 0 0 4 0" /></svg>,
  units: <svg {...p}><rect x="9" y="2.5" width="6" height="5" rx="1" /><rect x="2.5" y="16.5" width="6" height="5" rx="1" /><rect x="15.5" y="16.5" width="6" height="5" rx="1" /><path d="M12 7.5v4.5M5.5 16.5V12h13v4.5" /></svg>,
  members: <svg {...p}><circle cx="9" cy="8" r="3.2" /><path d="M2.8 20a6.2 6.2 0 0 1 12.4 0" /><circle cx="17" cy="9" r="2.5" /><path d="M16.5 14.2a5 5 0 0 1 5 5" /></svg>,
  equipment: <svg {...p}><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3.5 17.5l3 3 5.8-5.8a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.5-.5-.5-2.5z" /></svg>,
  server: <svg {...p}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z" /></svg>,
  logout: <svg {...p}><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="M16 17l5-5-5-5M21 12H9" /></svg>,
  arrow: <svg {...p}><path d="M7 17L17 7M8 7h9v9" /></svg>,
  edit: <svg {...p}><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M13.5 6.5l4 4" /></svg>,
  plus: <svg {...p}><path d="M12 5v14M5 12h14" /></svg>,
  minus: <svg {...p}><path d="M5 12h14" /></svg>,
  locate: <svg {...p}><path d="M3 11l18-8-8 18-2-8z" /></svg>,
  layers: <svg {...p}><path d="M12 3l9 5-9 5-9-5z" /><path d="M3 13l9 5 9-5" /></svg>,
  info: <svg {...p}><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.5" /></svg>,
  close: <svg {...p}><path d="M6 6l12 12M18 6L6 18" /></svg>,
  spark: <svg {...p}><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M18 6l-2.5 2.5M8.5 15.5L6 18" /></svg>,
};

/** 24시간 HH:MM:SS (한국어 표기 '8시 43분' 대신 계기판처럼) */
export const hhmmss = (d: Date) => [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');

/** 오른쪽 위 ↗ 같은 작은 사각 아이콘 버튼 */
export function IconBtn({ icon, label, onClick, tone }: { icon: ReactNode; label: string; onClick(): void; tone?: 'accent' | 'danger' }) {
  return <button type="button" className={`ad-ibtn${tone ? ` ${tone}` : ''}`} title={label} aria-label={label} onClick={onClick}>{icon}</button>;
}

/** 'COORDINATES | 값' 처럼 이름과 값을 나눈 칩 */
export function Readout({ k, children, tone }: { k: string; children: ReactNode; tone?: 'ok' | 'warn' | 'bad' }) {
  return <span className={`ad-readout${tone ? ` ${tone}` : ''}`}><em>{k}</em><b>{children}</b></span>;
}
