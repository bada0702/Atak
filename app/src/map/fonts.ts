/**
 * 지도 글자(지명) 글꼴 — 폐쇄망이라 글꼴 서버(glyphs PBF)를 쓰지 않고, 앱에 들어 있는 IBM Plex Sans KR
 * (OFL, 한글·라틴 전부) woff2 파일을 MapLibre 스타일의 `font-faces` 로 넘겨 단말에서 직접 그린다.
 * fontsource 가 글꼴을 유니코드 구간별 조각 파일로 나눠 두었으므로, 그 CSS 의 unicode-range 를 읽어
 * 조각마다 구간을 붙인다 (지도에 나오는 글자가 든 조각만 내려받는다).
 */
import type { StyleSpecification } from 'maplibre-gl';
import css from '@fontsource/ibm-plex-sans-kr/500.css?raw';

/** 지도 text-font 에 쓰는 글꼴 이름 */
export const MAP_FONT = 'Plex KR Medium';

const files = import.meta.glob('../../node_modules/@fontsource/ibm-plex-sans-kr/files/*-500-normal.woff2',
  { query: '?url', import: 'default', eager: true }) as Record<string, string>;

type Face = { url: string; 'unicode-range'?: string[] };

function faces(): Face[] {
  const byName = new Map(Object.entries(files).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1), url]));
  const out: Face[] = [];
  for (const block of css.split('@font-face').slice(1)) {
    const file = /url\(\.\/files\/([^)]+\.woff2)\)/.exec(block)?.[1];
    const url = file && byName.get(file);
    if (!url) continue;
    const range = /unicode-range:\s*([^;]+);/.exec(block)?.[1];
    out.push(range ? { url, 'unicode-range': range.split(',').map(r => r.trim()) } : { url });
  }
  return out;
}

export const MAP_FONT_FACES = { [MAP_FONT]: faces() } as unknown as NonNullable<StyleSpecification['font-faces']>;
