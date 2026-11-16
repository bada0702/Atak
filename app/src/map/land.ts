/**
 * 지상 부대 부호 (육군·해병) — MIL-STD-2525 / APP-6 지상 부대 틀을 따른다.
 *   피아 틀: 아군 직사각형 · 적 마름모 · 중립 정사각형 · 미상 네잎(클로버)
 *   병과 기호: 틀 안에 그린다 (보병 X, 기갑 타원, 포병 점, 정찰 사선, 공병 ⊓, 상륙 물결 …)
 *   제대 표시: 틀 위 (팀 Ø · 분대 • · 반 •• · 소대 ••• · 중대 | · 대대 || · 연대 ||| · 여단 X · 사단 XX)
 *   지휘소: 틀 왼쪽 아래로 내린 깃대
 * ATHENA 해상 부호(NTDS)와 섞여도 구분되도록 틀 모양이 다르다.
 * 좌표계는 24칸 격자이며, 제대 표시·깃대 자리를 위해 viewBox 를 -2 -2 28 28 로 넓혀 그린다.
 */
import type { Frame } from './ntds';

export type LandIcon =
  | 'inf' | 'mech' | 'arm' | 'rec' | 'art' | 'spa' | 'mor' | 'mlrs' | 'eng' | 'at' | 'ad' | 'sig' | 'med'
  | 'sup' | 'avn' | 'sof' | 'snp' | 'tank' | 'truck' | 'per' | 'mp' | 'cbrn' | 'uav'
  | 'minf' | 'aav' | 'mrec' | 'amph' | 'mart';

export type SymbolGroup = 'army' | 'marine' | 'navy' | 'common';

export interface LandSymbol { id: LandIcon; name: string; group: 'army' | 'marine' }

/** 선택 목록에 보이는 순서 */
export const LAND_SYMBOLS: LandSymbol[] = [
  { id: 'inf', name: '보병', group: 'army' },
  { id: 'mech', name: '기계화보병', group: 'army' },
  { id: 'arm', name: '기갑', group: 'army' },
  { id: 'tank', name: '전차', group: 'army' },
  { id: 'rec', name: '수색·정찰', group: 'army' },
  { id: 'art', name: '포병', group: 'army' },
  { id: 'spa', name: '자주포', group: 'army' },
  { id: 'mlrs', name: '다연장', group: 'army' },
  { id: 'mor', name: '박격포', group: 'army' },
  { id: 'at', name: '대전차', group: 'army' },
  { id: 'ad', name: '방공', group: 'army' },
  { id: 'eng', name: '공병', group: 'army' },
  { id: 'sig', name: '통신', group: 'army' },
  { id: 'med', name: '의무', group: 'army' },
  { id: 'sup', name: '보급·수송', group: 'army' },
  { id: 'truck', name: '차량', group: 'army' },
  { id: 'avn', name: '항공(회전익)', group: 'army' },
  { id: 'uav', name: '드론·무인기', group: 'army' },
  { id: 'sof', name: '특수전', group: 'army' },
  { id: 'snp', name: '저격', group: 'army' },
  { id: 'mp', name: '헌병', group: 'army' },
  { id: 'cbrn', name: '화생방', group: 'army' },
  { id: 'per', name: '개인', group: 'army' },
  { id: 'minf', name: '해병 보병', group: 'marine' },
  { id: 'mrec', name: '해병 수색', group: 'marine' },
  { id: 'aav', name: '상륙돌격장갑차', group: 'marine' },
  { id: 'amph', name: '상륙부대', group: 'marine' },
  { id: 'mart', name: '해병 포병', group: 'marine' },
];

export const LAND_IDS = new Set<string>(LAND_SYMBOLS.map(s => s.id));

export type Echelon = 'team' | 'squad' | 'section' | 'platoon' | 'company' | 'battalion' | 'regiment' | 'brigade' | 'division';
export const ECHELONS: { id: Echelon; ko: string }[] = [
  { id: 'team', ko: '팀' }, { id: 'squad', ko: '분대' }, { id: 'section', ko: '반' }, { id: 'platoon', ko: '소대' },
  { id: 'company', ko: '중대' }, { id: 'battalion', ko: '대대' }, { id: 'regiment', ko: '연대' },
  { id: 'brigade', ko: '여단' }, { id: 'division', ko: '사단' },
];

export const LAND_VIEWBOX = '-2 -2 28 28';

const f = (n: number) => +n.toFixed(2);
const L = (pts: [number, number][], close = false) => `<path d="M${pts.map(([x, y]) => `${f(x)} ${f(y)}`).join(' L')}${close ? ' Z' : ''}"/>`;

interface Box { x0: number; y0: number; x1: number; y1: number }

/** 틀 모양과, 병과 기호를 그릴 안쪽 상자, 틀 위·아래 끝 */
function frame(fr: Frame): { shape: string; box: Box; top: number; bottomLeft: [number, number] } {
  switch (fr) {
    case 'friend':
      return { shape: '<rect x="2.5" y="6.5" width="19" height="13"/>', box: { x0: 2.5, y0: 6.5, x1: 21.5, y1: 19.5 }, top: 6.5, bottomLeft: [2.5, 19.5] };
    case 'hostile':
      return { shape: L([[2.5, 13], [12, 3.5], [21.5, 13], [12, 22.5]], true), box: { x0: 7, y0: 8, x1: 17, y1: 18 }, top: 3.5, bottomLeft: [2.5, 13] };
    case 'neutral':
      return { shape: '<rect x="4.5" y="5.5" width="15" height="15"/>', box: { x0: 4.5, y0: 5.5, x1: 19.5, y1: 20.5 }, top: 5.5, bottomLeft: [4.5, 20.5] };
    case 'unknown':
      return {
        shape: '<path d="M7.5 8.5 A4.5 4.5 0 0 1 16.5 8.5 A4.5 4.5 0 0 1 16.5 17.5 A4.5 4.5 0 0 1 7.5 17.5 A4.5 4.5 0 0 1 7.5 8.5 Z"/>',
        box: { x0: 6.5, y0: 8, x1: 17.5, y1: 18 }, top: 4, bottomLeft: [5, 17.5],
      };
  }
}

const wave = (b: Box, y: number) => {
  const w = b.x1 - b.x0, x = b.x0 + w * 0.18, step = (w * 0.64) / 4, a = Math.max(0.9, (b.y1 - b.y0) * 0.09);
  return `<path d="M${f(x)} ${f(y)} q${f(step / 2)} ${f(-a * 2)} ${f(step)} 0 t${f(step)} 0 t${f(step)} 0 t${f(step)} 0"/>`;
};

const T = (b: Box, text: string, size: number) =>
  `<text x="${f((b.x0 + b.x1) / 2)}" y="${f((b.y0 + b.y1) / 2 + size * 0.36)}" text-anchor="middle" font-family="Arial, sans-serif" font-weight="700" font-size="${size}" stroke="none">${text}</text>`;

/** 병과 기호: { stroke: 선, fill: 채움 } */
function icon(id: LandIcon, b: Box): { stroke: string; fill: string } {
  const w = b.x1 - b.x0, h = b.y1 - b.y0, cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
  const X = L([[b.x0, b.y0], [b.x1, b.y1]]) + L([[b.x0, b.y1], [b.x1, b.y0]]);
  const oval = (sx = 0.62, sy = 0.5) => `<rect x="${f(cx - (w * sx) / 2)}" y="${f(cy - (h * sy) / 2)}" width="${f(w * sx)}" height="${f(h * sy)}" rx="${f((h * sy) / 2)}"/>`;
  const dot = (r = Math.min(w, h) * 0.14, y = cy) => `<circle cx="${f(cx)}" cy="${f(y)}" r="${f(r)}"/>`;
  const low = b.y1 - h * 0.2;
  switch (id) {
    case 'inf': return { stroke: X, fill: '' };
    case 'mech': return { stroke: X + oval(0.5, 0.42), fill: '' };
    case 'arm': return { stroke: oval(), fill: '' };
    case 'tank': return { stroke: oval(0.55, 0.42) + L([[cx + w * 0.27, cy], [b.x1 - w * 0.04, cy]]), fill: '' };
    case 'rec': return { stroke: L([[b.x0, b.y1], [b.x1, b.y0]]), fill: '' };
    case 'art': return { stroke: '', fill: dot() };
    case 'spa': return { stroke: oval(0.62, 0.55), fill: dot(Math.min(w, h) * 0.1) };
    case 'mlrs': return { stroke: '', fill: dot(Math.min(w, h) * 0.08, cy - h * 0.16) + `<circle cx="${f(cx - w * 0.14)}" cy="${f(cy + h * 0.14)}" r="${f(Math.min(w, h) * 0.08)}"/><circle cx="${f(cx + w * 0.14)}" cy="${f(cy + h * 0.14)}" r="${f(Math.min(w, h) * 0.08)}"/>` };
    case 'mor': {
      const r = Math.min(w, h) * 0.12, y = cy + h * 0.2;
      return { stroke: `<circle cx="${f(cx)}" cy="${f(y)}" r="${f(r)}"/>` + L([[cx, y - r], [cx, b.y0 + h * 0.15]]) + L([[cx - r, b.y0 + h * 0.32], [cx, b.y0 + h * 0.15], [cx + r, b.y0 + h * 0.32]]), fill: '' };
    }
    case 'eng': {
      const x0 = cx - w * 0.26, x1 = cx + w * 0.26, y0 = cy - h * 0.16, y1 = cy + h * 0.16;
      return { stroke: L([[x0, y1], [x0, y0], [x1, y0], [x1, y1]]) + L([[cx, y0], [cx, y1]]), fill: '' };
    }
    case 'at': return { stroke: L([[b.x0, b.y1], [cx, b.y0], [b.x1, b.y1]]), fill: '' };
    case 'ad': {
      const x0 = b.x0 + w * 0.12, x1 = b.x1 - w * 0.12, r = (x1 - x0) / 2;
      return { stroke: `<path d="M${f(x0)} ${f(b.y1)} A${f(r)} ${f(Math.min(r, h * 0.55))} 0 0 1 ${f(x1)} ${f(b.y1)}"/>`, fill: '' };
    }
    case 'sig': return { stroke: L([[b.x0, b.y0], [cx - w * 0.06, cy + h * 0.18], [cx + w * 0.06, cy - h * 0.18], [b.x1, b.y1]]), fill: '' };
    case 'med': return { stroke: L([[cx, b.y0], [cx, b.y1]]) + L([[b.x0, cy], [b.x1, cy]]), fill: '' };
    case 'sup': return { stroke: L([[b.x0, low], [b.x1, low]]), fill: '' };
    case 'truck': {
      const x0 = cx - w * 0.28, x1 = cx + w * 0.28, y0 = cy - h * 0.2, y1 = cy + h * 0.1, r = Math.min(w, h) * 0.08;
      return { stroke: `<rect x="${f(x0)}" y="${f(y0)}" width="${f(x1 - x0)}" height="${f(y1 - y0)}"/><circle cx="${f(x0 + r * 1.6)}" cy="${f(y1 + r * 1.5)}" r="${f(r)}"/><circle cx="${f(x1 - r * 1.6)}" cy="${f(y1 + r * 1.5)}" r="${f(r)}"/>`, fill: '' };
    }
    case 'avn': {
      const dx = w * 0.3, dy = h * 0.22;
      return { stroke: L([[cx - dx, cy - dy], [cx + dx, cy + dy], [cx + dx, cy - dy], [cx - dx, cy + dy]], true), fill: '' };
    }
    case 'uav': {
      const dx = w * 0.3, dy = h * 0.16;
      return { stroke: L([[cx - dx, cy - dy], [cx, cy + dy], [cx + dx, cy - dy]]) + L([[cx - dx * 0.4, cy - dy * 0.2], [cx, cy + dy * 0.4], [cx + dx * 0.4, cy - dy * 0.2]]), fill: '' };
    }
    case 'sof': return { stroke: '', fill: T(b, 'SF', Math.min(h * 0.55, 6.5)) };
    case 'mp': return { stroke: '', fill: T(b, 'MP', Math.min(h * 0.55, 6.5)) };
    case 'cbrn': {
      return { stroke: L([[cx - w * 0.22, b.y1 - h * 0.12], [cx + w * 0.22, b.y0 + h * 0.12]]) + L([[cx + w * 0.22, b.y1 - h * 0.12], [cx - w * 0.22, b.y0 + h * 0.12]]), fill: dot(Math.min(w, h) * 0.07, b.y0 + h * 0.15) };
    }
    case 'snp': {
      const r = Math.min(w, h) * 0.27;
      return { stroke: `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r)}"/>` + L([[cx, cy - r * 1.5], [cx, cy + r * 1.5]]) + L([[cx - r * 1.5, cy], [cx + r * 1.5, cy]]), fill: '' };
    }
    case 'per': {
      const r = Math.min(w, h) * 0.12;
      return { stroke: L([[cx, cy - h * 0.12], [cx, cy + h * 0.18]]) + L([[cx - w * 0.14, cy], [cx + w * 0.14, cy]]) + L([[cx - w * 0.1, cy + h * 0.36], [cx, cy + h * 0.18], [cx + w * 0.1, cy + h * 0.36]]), fill: `<circle cx="${f(cx)}" cy="${f(cy - h * 0.24)}" r="${f(r)}"/>` };
    }
    // 해병: 상륙(물결)을 병과 기호에 더한다
    case 'minf': return { stroke: X + wave(b, b.y1 - h * 0.12), fill: '' };
    case 'mrec': return { stroke: L([[b.x0, b.y1], [b.x1, b.y0]]) + wave(b, b.y1 - h * 0.16), fill: '' };
    case 'aav': return { stroke: `<rect x="${f(cx - w * 0.3)}" y="${f(cy - h * 0.28)}" width="${f(w * 0.6)}" height="${f(h * 0.36)}" rx="${f(h * 0.18)}"/>` + wave(b, b.y1 - h * 0.14), fill: '' };
    case 'amph': return { stroke: wave(b, cy - h * 0.06) + wave(b, cy + h * 0.2), fill: '' };
    case 'mart': return { stroke: wave(b, b.y1 - h * 0.14), fill: dot(Math.min(w, h) * 0.13, cy - h * 0.08) };
  }
}

function echelonMark(ech: string | undefined, top: number): { stroke: string; fill: string } {
  if (!ech) return { stroke: '', fill: '' };
  const base = top - 1.2, cx = 12;
  const dots = (n: number) => Array.from({ length: n }, (_, i) => `<circle cx="${f(cx + (i - (n - 1) / 2) * 3)}" cy="${f(base - 1.1)}" r="1.1"/>`).join('');
  const bars = (n: number) => Array.from({ length: n }, (_, i) => L([[cx + (i - (n - 1) / 2) * 2.4, base], [cx + (i - (n - 1) / 2) * 2.4, base - 3.2]])).join('');
  const xs = (n: number) => Array.from({ length: n }, (_, i) => {
    const x = cx + (i - (n - 1) / 2) * 3.6;
    return L([[x - 1.4, base], [x + 1.4, base - 3]]) + L([[x - 1.4, base - 3], [x + 1.4, base]]);
  }).join('');
  switch (ech) {
    case 'team': return { stroke: `<circle cx="${cx}" cy="${f(base - 1.5)}" r="1.5"/>` + L([[cx - 2, base + 0.4], [cx + 2, base - 3.4]]), fill: '' };
    case 'squad': return { stroke: '', fill: dots(1) };
    case 'section': return { stroke: '', fill: dots(2) };
    case 'platoon': return { stroke: '', fill: dots(3) };
    case 'company': return { stroke: bars(1), fill: '' };
    case 'battalion': return { stroke: bars(2), fill: '' };
    case 'regiment': return { stroke: bars(3), fill: '' };
    case 'brigade': return { stroke: xs(1), fill: '' };
    case 'division': return { stroke: xs(2), fill: '' };
    default: return { stroke: '', fill: '' };
  }
}

/** 지상 부대 부호 몸체 (틀 + 병과 + 제대 + 지휘소 깃대) */
export function landBody(id: LandIcon, fr: Frame, echelon?: string, hq?: boolean): { stroke: string; fill: string } {
  const fm = frame(fr);
  const ic = icon(id, fm.box);
  const ec = echelonMark(echelon, fm.top);
  const staff = hq ? L([[fm.bottomLeft[0], fm.bottomLeft[1]], [fm.bottomLeft[0], 25.5]]) : '';
  return { stroke: fm.shape + ic.stroke + ec.stroke + staff, fill: ic.fill + ec.fill };
}
