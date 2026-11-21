import type { ReactNode } from 'react';
import { svgUri, targetSvg } from '../map/ntds';
import type { Target } from '../types';

/** 목록 기호 — 지도와 같은 ATHENA NTDS 부호 (size 는 테두리 크기 기준) */
export function TypeGlyph({ t, size = 12 }: { t: Target; size?: number }) {
  const px = Math.round(size * 1.6); // 부호 테두리는 24칸 중 15칸을 차지한다
  return <img className="glyph" src={svgUri(targetSvg(t, px * 2))} width={px} height={px} alt="" aria-hidden draggable={false} />;
}

/** 시안의 경과 시간 표기 00:42 (분:초), 1시간 이상은 시간 */
export function mmss(fromMs: number | null, now: number): string {
  if (fromMs == null) return '--:--';
  const s = Math.max(0, Math.floor((now - fromMs) / 1000));
  if (s >= 86400) return `${Math.floor(s / 86400)}일`;
  if (s >= 3600) return `${Math.floor(s / 3600)}시간`;
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function Eyebrow({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="eyebrow-row">
      <span className="eyebrow">{children}</span>
      {right != null && <span className="eyebrow-right">{right}</span>}
    </div>
  );
}

/** 데이터가 없을 때: 지어내지 않고 이유를 보여 준다 */
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty-box">
      <div className="empty-title">{title}</div>
      {children && <div className="empty-desc">{children}</div>}
    </div>
  );
}
