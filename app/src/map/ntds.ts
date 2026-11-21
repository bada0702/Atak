/**
 * ATHENA 표적 부호 — ATHENA v4 src/map/ntdsSymbols.ts · targetIcons.ts 를 그대로 옮긴 것 (NTDS 표기).
 *   피아 테두리: 아군 원 · 적 마름모 · 미상 사각 · 중립 십자(안쪽 0.6r)
 *   영역: 공중 = 위 반쪽 · 수상/지상 = 닫힌 도형 · 수중 = 아래 반쪽 · 지상 받침선 · 우주 윗선
 *   표식: 가운데 점 · 헬기 귀 · 지휘함 세로선 · 미사일 M · 어뢰 T · 사용자 문자
 *   자함: 청록 이중 원 + 십자
 * 부호 정의는 ATHENA(/api/v1/symbols, 게이트웨이 중계)에서 받고, 받기 전에는 BUILTIN 을 쓴다.
 * ATHENA 쪽 형상이 바뀌면 이 파일도 같이 고쳐야 한다.
 */
import { isOwnShip, statusOf, type Target } from '../types';
import { LAND_SYMBOLS, LAND_VIEWBOX, landBody, type LandIcon } from './land';

export type Frame = 'friend' | 'hostile' | 'unknown' | 'neutral';
/** unit = 지상 부대(육군·해병, MIL-STD-2525 틀) — land.ts */
export type SymbolBase = 'air' | 'surface' | 'subsurface' | 'land' | 'space' | 'bearing' | 'unit';
export type SymbolMark = 'dot' | 'none' | 'helicopter' | 'command' | 'missile' | 'torpedo' | 'text' | 'ew' | 'asw' | LandIcon;

export interface SymbolDef {
  id: string;
  name: string;
  base: SymbolBase;
  mark: SymbolMark;
  mark_text: string;
  sort: number;
  legacy_type: string;
}

const B = (id: string, name: string, base: SymbolBase, mark: SymbolMark, sort: number, legacy: string, mark_text = ''): SymbolDef =>
  ({ id, name, base, mark, mark_text, sort, legacy_type: legacy });

export const BUILTIN: SymbolDef[] = [
  B('aircraft', '항공기', 'air', 'dot', 10, 'aircraft'),
  B('helicopter', '헬기', 'air', 'helicopter', 11, 'aircraft'),
  B('missile', '미사일', 'air', 'missile', 12, 'aircraft'),
  B('uav', '무인기', 'air', 'text', 13, 'aircraft', 'U'),
  B('p3c', 'P-3C 해상초계기', 'air', 'text', 14, 'aircraft', 'P'),
  B('ship', '함정', 'surface', 'dot', 20, 'ship'),
  B('command_ship', '지휘함', 'surface', 'command', 21, 'ship'),
  B('usv', '무인수상정', 'surface', 'text', 22, 'ship', 'U'),
  B('emergency_point', '긴급 지점', 'surface', 'text', 23, 'ship', 'E'),
  B('sonobuoy', '소노부이', 'surface', 'text', 24, 'ship', 'SB'),
  B('submarine', '잠수함', 'subsurface', 'dot', 30, 'submarine'),
  B('torpedo', '어뢰', 'subsurface', 'torpedo', 31, 'submarine'),
  B('uuv', '무인잠수정', 'subsurface', 'text', 32, 'submarine', 'U'),
  B('land', '육상', 'land', 'dot', 40, 'land'),
  B('land_point', '육상 지점', 'land', 'text', 41, 'land', 'P'),
  B('space', '우주', 'space', 'dot', 50, 'space'),
  B('ballistic_missile', '탄도미사일', 'space', 'missile', 51, 'space'),
  B('ew_bearing', 'EW 방위선', 'bearing', 'ew', 60, 'ew_bearing'),
  B('asw_bearing', 'ASW 방위선', 'bearing', 'asw', 61, 'asw_bearing'),
  // 육군·해병 지상 부대 (부호 id = 병과 기호)
  ...LAND_SYMBOLS.map((l, i) => B(l.id, l.name, 'unit', l.id, 100 + i, 'land')),
];

/** 해군·공통 부호 중 단말에서 고를 수 있는 것 (접촉 보고 팔레트) */
export const NAVY_PICK = ['ship', 'command_ship', 'submarine', 'usv', 'uuv', 'aircraft', 'helicopter', 'uav', 'missile', 'land', 'land_point'];

let defs = new Map(BUILTIN.map(d => [d.id, d]));
export const symbolDef = (id: string) => defs.get(id);
let version = 0;
export const symbolVersion = () => version;

/** ATHENA 에서 받은 부호 목록을 더한다 (사용자 정의 부호 반영). 내장 육군·해병 부호는 그대로 둔다. */
export function setSymbols(list: SymbolDef[] | undefined) {
  if (!list?.length) return;
  defs = new Map([...BUILTIN, ...list.filter(d => d.base !== 'unit')].map(d => [d.id, d]));
  version += 1;
}

/** 표적의 부호 정의: symbol(구체 부호) → type(종류 기본 부호) → 수상 */
export const symbolOf = (t: { symbol?: string | null; type?: string }) =>
  (t.symbol && defs.get(t.symbol)) || (t.type && defs.get(t.type)) || defs.get('ship')!;

export const frameOf = (status?: string): Frame =>
  status === 'friendly' ? 'friend'
    : status === 'enemy' || status === 'danger' ? 'hostile'
      : status === 'neutral' ? 'neutral' : 'unknown';

export const isLob = (type?: string) => type === 'ew_bearing' || type === 'asw_bearing';

// ── 형상 (viewBox 24×24, 중심 12,12) ──
const C = 12, R = 7.5;
const f = (n: number) => +n.toFixed(2);
const P = (pts: [number, number][], close = false) => `<path d="M${pts.map(([x, y]) => `${f(x)} ${f(y)}`).join(' L')}${close ? ' Z' : ''}"/>`;

function frameShape(base: SymbolBase, frame: Frame): string {
  const r = R, cx = C, cy = C, i = 0.6 * r;
  const half = base === 'air' || base === 'space' ? -1 : base === 'subsurface' ? 1 : 0;
  if (half === 0) {
    switch (frame) {
      case 'friend': return `<circle cx="${cx}" cy="${cy}" r="${r}"/>`;
      case 'hostile': return P([[cx - r, cy], [cx, cy - r], [cx + r, cy], [cx, cy + r]], true);
      case 'unknown': return P([[cx - r, cy - r], [cx + r, cy - r], [cx + r, cy + r], [cx - r, cy + r]], true);
      case 'neutral': return P([[cx - i, cy - r], [cx + i, cy - r], [cx + i, cy - i], [cx + r, cy - i], [cx + r, cy + i], [cx + i, cy + i],
        [cx + i, cy + r], [cx - i, cy + r], [cx - i, cy + i], [cx - r, cy + i], [cx - r, cy - i], [cx - i, cy - i]], true);
    }
  }
  const s = half;
  switch (frame) {
    case 'friend': return `<path d="M${cx - r} ${cy} A${r} ${r} 0 0 ${s < 0 ? 1 : 0} ${cx + r} ${cy}"/>`;
    case 'hostile': return P([[cx - r, cy], [cx, cy + s * r], [cx + r, cy]]);
    case 'unknown': return P([[cx - r, cy], [cx - r, cy + s * r], [cx + r, cy + s * r], [cx + r, cy]]);
    case 'neutral': return P([[cx - r, cy], [cx - r, cy + s * i], [cx - i, cy + s * i], [cx - i, cy + s * r], [cx + i, cy + s * r],
      [cx + i, cy + s * i], [cx + r, cy + s * i], [cx + r, cy]]);
  }
}

const HELI_INSET: Record<Frame, number> = { friend: 1 / Math.SQRT2, hostile: 0.5, neutral: 0.6, unknown: 1 };

function markShape(d: SymbolDef, frame: Frame): { stroke: string; fill: string } {
  const r = R, cx = C, cy = C;
  const dot = `<circle cx="${cx}" cy="${cy}" r="1.5"/>`;
  switch (d.mark) {
    case 'none': return { stroke: '', fill: '' };
    case 'helicopter': {
      const k = HELI_INSET[frame];
      const ear = (sx: number) => P([[cx + sx * r * k, cy - r * k], [cx + sx * r, cy - r], [cx + sx * 1.3 * r, cy - r]]);
      return { stroke: ear(-1) + ear(1), fill: dot };
    }
    case 'command': {
      const dx = 0.3 * r;
      const h = frame === 'friend' ? Math.sqrt(r * r - dx * dx) : frame === 'hostile' ? r - dx : r;
      return { stroke: P([[cx - dx, cy - h], [cx - dx, cy + h]]) + P([[cx + dx, cy - h], [cx + dx, cy + h]]), fill: dot };
    }
    case 'missile': {
      const w = 0.24 * r * 1.6, h = 0.4 * r * 1.3;
      return { stroke: P([[cx - w, cy + h], [cx - w, cy - h], [cx, cy + 0.3 * h], [cx + w, cy - h], [cx + w, cy + h]]), fill: '' };
    }
    case 'torpedo': {
      const s = 0.4 * r * 1.3;
      return { stroke: P([[cx - s, cy - s], [cx + s, cy - s]]) + P([[cx, cy - s], [cx, cy + s]]), fill: '' };
    }
    case 'text': {
      const t = (d.mark_text || '?').slice(0, 3);
      const size = t.length >= 3 ? 5.2 : t.length === 2 ? 6.5 : 8;
      const y = d.base === 'air' || d.base === 'space' ? cy - 1 : d.base === 'subsurface' ? cy + 5 : cy + 2.8;
      const esc = t.replace(/[<>&"]/g, c => `&#${c.charCodeAt(0)};`);
      return { stroke: '', fill: `<text x="${cx}" y="${y}" text-anchor="middle" font-family="Arial, sans-serif" font-weight="700" font-size="${size}" stroke="none">${esc}</text>` };
    }
    default: return { stroke: '', fill: dot };
  }
}

const BEARING: Record<string, string> = {
  ew: '<circle cx="12" cy="12" r="4" stroke-dasharray="2 2"/><path d="M4 4 L12 12 L20 4"/>',
  asw: '<path d="M8 15 Q12 19 16 15 M5.5 12.5 Q12 19 18.5 12.5"/>',
};

function symbolBody(d: SymbolDef, frame: Frame, echelon?: string, hq?: boolean): { stroke: string; fill: string } {
  if (d.base === 'unit') return landBody(d.mark as LandIcon, frame, echelon, hq);
  if (d.base === 'bearing') return { stroke: BEARING[d.mark] ?? BEARING.ew, fill: '<circle cx="12" cy="12" r="1.5"/>' };
  let stroke = frameShape(d.base, frame);
  if (d.base === 'land') stroke += P([[C - R - 1.5, C + R + 2.6], [C + R + 1.5, C + R + 2.6]]);
  if (d.base === 'space') stroke += P([[C - 4, C - R - 2.4], [C + 4, C - R - 2.4]]);
  const m = markShape(d, frame);
  return { stroke: stroke + m.stroke, fill: m.fill };
}

/** 어두운 테두리를 먼저 그려 밝은 지도 위에서도 묻히지 않게 한다 (ATHENA symbolSvg 와 같음) */
export function symbolSvg(d: SymbolDef, frame: Frame, color: string, px: number, echelon?: string, hq?: boolean): string {
  const { stroke, fill } = symbolBody(d, frame, echelon, hq);
  const vb = d.base === 'unit' ? LAND_VIEWBOX : '0 0 24 24';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="${vb}" fill="none" stroke-linejoin="round" stroke-linecap="round">`
    + `<g stroke="#000" stroke-opacity="0.65" stroke-width="4">${stroke}</g><g fill="#000" fill-opacity="0.65" stroke="#000" stroke-opacity="0.65" stroke-width="2.4">${fill}</g>`
    + `<g stroke="${color}" stroke-width="2">${stroke}</g><g fill="${color}" stroke="none">${fill}</g></svg>`;
}

const OWN_SHIP = '<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="3.6"/><path d="M12 1.5 V5 M12 19 V22.5 M1.5 12 H5 M19 12 H22.5"/>';
const OWN_COLOR = '#00ffff';

/** ATHENA TARGET_ICON_PX — 지도 위 심볼 크기(px) */
export const TARGET_ICON_PX = 27;

/** 표적 심볼의 이름(같은 이름 = 같은 그림) */
export function iconKey(t: Target): string {
  if (isOwnShip(t)) return `own|${OWN_COLOR}`;
  return `sym|${version}|${symbolOf(t).id}|${frameOf(t.status)}|${statusOf(t).color}|${t.echelon || ''}|${t.hq ? 1 : 0}`;
}

/** 표적 심볼 SVG (px 크기) */
export function targetSvg(t: Target, px: number): string {
  if (isOwnShip(t)) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke-linecap="round">`
      + `<g stroke="#000" stroke-opacity="0.65" stroke-width="4">${OWN_SHIP}</g><g stroke="${OWN_COLOR}" stroke-width="2">${OWN_SHIP}</g>`
      + `<circle cx="12" cy="12" r="1.4" fill="${OWN_COLOR}"/></svg>`;
  }
  return symbolSvg(symbolOf(t), frameOf(t.status), statusOf(t).color, px, t.echelon, t.hq);
}

export const svgUri = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

/** ATHENA 선택 표시: 얇은 흰 점선 원 + 옅은 유리 원판 (SELECTION_RING) */
export const SELECTION_RING_PX = 52;
export function selectionRingSvg(): string {
  const S = SELECTION_RING_PX * 2, c = S / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}" fill="none">
    <defs><radialGradient id="disc" cx="50%" cy="30%" r="70%">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.28"/><stop offset="1" stop-color="#ffffff" stop-opacity="0.08"/>
    </radialGradient></defs>
    <circle cx="${c}" cy="${c}" r="${TARGET_ICON_PX + 6}" fill="url(#disc)" stroke="#ffffff" stroke-opacity="0.35" stroke-width="1.5"/>
    <circle cx="${c}" cy="${c}" r="${c - 2}" stroke="#ffffff" stroke-opacity="0.9" stroke-width="2" stroke-dasharray="6 5" stroke-linecap="round"/>
  </svg>`;
}

/** ATHENA 라벨: 표적 번호(없으면 이름) */
export const labelText = (t: Target) => t.tn || t.name || '미확인';
