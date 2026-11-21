/**
 * 관리자 화면의 표적 부호 — 단말 지도와 같은 그림(ATHENA NTDS · 지상 부대 MIL-STD-2525 · 통제 표식)을 쓴다.
 * 표 안의 작은 아이콘과 상황 지도 이미지가 모두 여기서 나온다.
 */
import { useMemo } from 'react';
import { areaKind, lineKind, markerSvg, unitSvg } from '../map/marks';
import { svgUri, TARGET_ICON_PX, targetSvg } from '../map/ntds';
import type { SharedObject, Target } from '../types';

/** 선·구역 견본 그림 */
function swatchSvg(kind: 'line' | 'area', color: string, px: number, dash: number[] = []): string {
  const d = kind === 'line' ? 'M3 17 L10 9 L15 14 L21 6' : 'M4 7 L14 4 L20 11 L16 20 L6 18 Z';
  const top = kind === 'line'
    ? `<path d="${d}" stroke="${color}" stroke-width="2.6"${dash.length ? ` stroke-dasharray="${dash.map(n => n * 0.6).join(' ')}"` : ''}/>`
    : `<path d="${d}" fill="${color}" fill-opacity="0.25" stroke="${color}" stroke-width="2" stroke-dasharray="3 1.5"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke-linejoin="round" stroke-linecap="round">`
    + `<path d="${d}" stroke="#000" stroke-opacity="0.55" stroke-width="4.5"/>${top}</svg>`;
}

/** 공유 객체(모바일 표적)의 부호 그림 이름과 SVG. 지점이 아니면 견본 */
export function objIcon(o: Pick<SharedObject, 'kind' | 'data'>, px: number): { key: string; svg: () => string } {
  const d = o.data;
  if (o.kind === 'contact') {
    const sym = String(d.symbol || 'land'), st = String(d.affiliation || 'enemy'), ech = String(d.echelon || '');
    return { key: `c|${sym}|${st}|${ech}`, svg: () => unitSvg(sym, st, px, ech || undefined) };
  }
  if (o.kind === 'line') {
    const k = lineKind(String(d.icon || ''));
    const c = String(d.color || k.color);
    return { key: `ln|${k.id}|${c}`, svg: () => swatchSvg('line', c, px, k.dash) };
  }
  if (o.kind === 'area') {
    const k = areaKind(String(d.icon || ''));
    const c = String(d.color || k.color);
    return { key: `ar|${k.id}|${c}`, svg: () => swatchSvg('area', c, px) };
  }
  const k = o.kind === 'request' ? (d.type === 'medevac' ? 'cas' : 'obj') : String(d.icon || 'poi');
  return { key: `m|${k}|0`, svg: () => markerSvg(k, px) };
}

export const opacityOf = (o: Pick<SharedObject, 'data'>) => Math.min(1, Math.max(0.1, Number(o.data.opacity) || 1));

/** 표 안 아이콘: 모바일 표적 */
export function ObjGlyph({ o, size = 26, opacity }: { o: Pick<SharedObject, 'kind' | 'data'>; size?: number; opacity?: number }) {
  const { key, svg } = objIcon(o, size * 2);
  const src = useMemo(() => svgUri(svg()), [key, size]); // eslint-disable-line react-hooks/exhaustive-deps
  return <img src={src} width={size} height={size} alt="" draggable={false} className="ad-glyph" style={{ opacity: opacity ?? opacityOf(o) }} />;
}

/** 표 안 아이콘: ATHENA 표적 (NTDS 부호, 상태 색) */
export function TargetGlyph({ t, size = 26 }: { t: Target; size?: number }) {
  const src = svgUri(targetSvg(t, size * 2));
  return <img src={src} width={size} height={size} alt="" draggable={false} className="ad-glyph" />;
}

export { TARGET_ICON_PX };
