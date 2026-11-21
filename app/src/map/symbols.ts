import type { Map as MLMap } from 'maplibre-gl';
import type { Target } from '../types';
import { iconKey, labelText, selectionRingSvg, svgUri, TARGET_ICON_PX, targetSvg } from './ntds';

/**
 * ATHENA 와 같은 심볼·라벨을 지도 이미지로 등록한다. SVG 는 비동기로 그려지므로
 * 표적 데이터를 지도에 넣기 전에 필요한 그림을 먼저 준비한다.
 */
const SCALE = 2; // 고해상도 화면용으로 2배로 그려 pixelRatio 2 로 등록
// ATHENA 라벨: '600 8px "JetBrains Mono"', 흰 글자, 배경 (0.03,0.05,0.08,0.7), 여백 4×2
// 관리자 대시보드 안(PC 큰 화면)에서는 TN 라벨을 1px 키운다
const BIG = typeof location !== 'undefined' && new URLSearchParams(location.search).get('embed') === 'admin';
const LABEL_FONT_PX = BIG ? 9 : 8;
const LABEL_FONT = `600 ${LABEL_FONT_PX * SCALE}px "JetBrains Mono", Consolas, monospace`;
const LABEL_H = BIG ? 18 : 16;
const LABEL_PAD_X = 4;
export const RING_KEY = 'sel-ring';
export const labelKey = (t: Target) => `lbl|${labelText(t)}`;

const pending = new Map<string, Promise<void>>();
let fontReady: Promise<unknown> | null = null;

function loadImage(svg: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = svgUri(svg);
  });
}

function labelImage(text: string): ImageData | null {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.font = LABEL_FONT;
  const w = Math.ceil(ctx.measureText(text).width / SCALE) + LABEL_PAD_X * 2;
  canvas.width = w * SCALE;
  canvas.height = LABEL_H * SCALE;
  ctx.font = LABEL_FONT;
  ctx.fillStyle = 'rgba(8, 13, 20, 0.7)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, canvas.width / 2, canvas.height / 2 + SCALE * 0.5);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

function add(map: MLMap, key: string, make: () => Promise<void>): Promise<void> {
  if (map.hasImage(key)) return Promise.resolve();
  let p = pending.get(key);
  if (!p) {
    p = make().catch(() => { /* 한 장 실패해도 나머지는 그린다 */ }).finally(() => pending.delete(key));
    pending.set(key, p);
  }
  return p;
}

/** 표적 외의 그림 (팀원·공유 객체): key 와 그리는 방법 */
export interface ExtraImage { key: string; svg?: () => string; px?: number; text?: string }

/** 표적들의 심볼·라벨과 선택 표시 그림, 그리고 추가 그림을 준비한다 */
export async function ensureImages(map: MLMap, targets: Target[], extra: ExtraImage[] = []): Promise<void> {
  fontReady ??= document.fonts?.load(`600 ${LABEL_FONT_PX}px "JetBrains Mono"`).catch(() => null) ?? Promise.resolve();
  await fontReady;
  const jobs: Promise<void>[] = [
    add(map, RING_KEY, async () => {
      const img = await loadImage(selectionRingSvg());
      if (!map.hasImage(RING_KEY)) map.addImage(RING_KEY, img, { pixelRatio: SCALE });
    }),
  ];
  for (const t of targets) {
    const ik = iconKey(t);
    jobs.push(add(map, ik, async () => {
      const img = await loadImage(targetSvg(t, TARGET_ICON_PX * SCALE));
      if (!map.hasImage(ik)) map.addImage(ik, img, { pixelRatio: SCALE });
    }));
    const lk = labelKey(t);
    jobs.push(add(map, lk, async () => {
      const data = labelImage(labelText(t));
      if (data && !map.hasImage(lk)) map.addImage(lk, data, { pixelRatio: SCALE });
    }));
  }
  for (const x of extra) {
    jobs.push(add(map, x.key, async () => {
      if (x.svg) {
        const img = await loadImage(x.svg());
        if (!map.hasImage(x.key)) map.addImage(x.key, img, { pixelRatio: SCALE });
      } else if (x.text != null) {
        const data = labelImage(x.text);
        if (data && !map.hasImage(x.key)) map.addImage(x.key, data, { pixelRatio: SCALE });
      }
    }));
  }
  await Promise.all(jobs);
}

export const textKey = (text: string) => `lbl|${text}`;
