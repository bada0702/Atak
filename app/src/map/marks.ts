/**
 * 팀 공유 그리기 — 지점 마커(통제 표식), 선, 구역의 종류·색·그림.
 * 지도에 글자 폰트를 받지 않으므로 표식 글자도 SVG 로 그린다.
 */
import { symbolDef, symbolSvg, frameOf } from './ntds';
import { statusOf } from '../types';

export interface MarkKind { id: string; ko: string; code: string; color: string; shape: 'circle' | 'square' | 'triangle' | 'diamond' | 'x' }

export const MARKERS: MarkKind[] = [
  { id: 'rp', ko: '집결지', code: 'RP', color: '#4aa8ff', shape: 'circle' },
  { id: 'lz', ko: '착륙지대', code: 'LZ', color: '#2fd36b', shape: 'square' },
  { id: 'op', ko: '관측소', code: 'OP', color: '#22e3ff', shape: 'triangle' },
  { id: 'cp', ko: '검문소', code: 'CP', color: '#c3a6ff', shape: 'square' },
  { id: 'obj', ko: '목표', code: 'OBJ', color: '#ff8a1f', shape: 'circle' },
  { id: 'poi', ko: '관심지점', code: '!', color: '#f5d000', shape: 'circle' },
  { id: 'obs', ko: '장애물', code: '', color: '#ff8a1f', shape: 'x' },
  { id: 'mine', ko: '지뢰·기뢰', code: 'M', color: '#ff4040', shape: 'diamond' },
  { id: 'ied', ko: 'IED', code: 'IED', color: '#ff4040', shape: 'diamond' },
  { id: 'cas', ko: '사상자', code: '+', color: '#ff4d4d', shape: 'circle' },
];
export const markerKind = (id?: string) => MARKERS.find(m => m.id === id) || MARKERS[5];

export const LINE_KINDS = [
  { id: 'phase', ko: '통제선', color: '#f5d000', dash: [6, 3] },
  { id: 'route', ko: '기동로', color: '#4aa8ff', dash: [] as number[] },
  { id: 'boundary', ko: '전투지경선', color: '#e6ebf2', dash: [10, 4, 2, 4] },
  { id: 'fire', ko: '사격통제선', color: '#ff4040', dash: [4, 3] },
];
export const AREA_KINDS = [
  { id: 'obj', ko: '목표지역', color: '#ff8a1f' },
  { id: 'aa', ko: '집결지역', color: '#4aa8ff' },
  { id: 'danger', ko: '위험지역', color: '#ff4040' },
  { id: 'nfa', ko: '사격금지', color: '#c3a6ff' },
  { id: 'rfa', ko: '화력제한', color: '#ffb020' },
  { id: 'search', ko: '수색구역', color: '#2fd36b' },
];
export const lineKind = (id?: string) => LINE_KINDS.find(k => k.id === id) || LINE_KINDS[0];
export const areaKind = (id?: string) => AREA_KINDS.find(k => k.id === id) || AREA_KINDS[0];

const esc = (t: string) => t.replace(/[<>&"]/g, c => `&#${c.charCodeAt(0)};`);

/** 마커 그림 (px: 실제 그릴 크기) */
export function markerSvg(kindId: string, px: number, pending = false): string {
  const k = markerKind(kindId);
  const c = k.color;
  let shape = '';
  switch (k.shape) {
    case 'circle': shape = '<circle cx="12" cy="12" r="8.5"/>'; break;
    case 'square': shape = '<rect x="3.5" y="3.5" width="17" height="17" rx="2"/>'; break;
    case 'triangle': shape = '<path d="M12 3 L21 20 L3 20 Z"/>'; break;
    case 'diamond': shape = '<path d="M12 2.5 L21.5 12 L12 21.5 L2.5 12 Z"/>'; break;
    case 'x': shape = '<path d="M5 5 L19 19 M19 5 L5 19"/>'; break;
  }
  const size = k.code.length >= 3 ? 5.6 : k.code.length === 2 ? 7 : 10;
  const y = k.shape === 'triangle' ? 17.2 : 12 + size * 0.36;
  const text = k.code ? `<text x="12" y="${y}" text-anchor="middle" font-family="Arial, sans-serif" font-weight="700" font-size="${size}" fill="${c}" stroke="#000" stroke-width="0.6" paint-order="stroke">${esc(k.code)}</text>` : '';
  const dash = pending ? ' stroke-dasharray="3 2"' : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke-linejoin="round" stroke-linecap="round">`
    + `<g stroke="#000" stroke-opacity="0.6" stroke-width="4">${shape}</g>`
    + `<g stroke="${c}" stroke-width="2" fill="rgba(4,7,11,0.55)"${dash}>${shape}</g>${text}</svg>`;
}

/** 접촉 보고·팀원 부호 그림 */
export function unitSvg(symbol: string, status: string, px: number, echelon?: string, hq?: boolean): string {
  const d = symbolDef(symbol) || symbolDef('land')!;
  return symbolSvg(d, frameOf(status), statusOf({ status }).color, px, echelon, hq);
}

/** 위치 두절된 팀원: 회색 */
export function staleSvg(symbol: string, px: number): string {
  const d = symbolDef(symbol) || symbolDef('per')!;
  return symbolSvg(d, 'friend', '#7d8796', px);
}
