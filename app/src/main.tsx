import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// 시안 글꼴 — 폐쇄망·저대역을 위해 번들에 포함 (한글은 쓰는 글자 범위만 내려받는다)
import '@fontsource/barlow-condensed/500.css';
import '@fontsource/barlow-condensed/600.css';
import '@fontsource/barlow-condensed/700.css';
import '@fontsource/share-tech-mono/400.css';
import '@fontsource/ibm-plex-sans-kr/400.css';
import '@fontsource/ibm-plex-sans-kr/500.css';
import '@fontsource/ibm-plex-sans-kr/600.css';
import App from './App';
import { bumpFonts } from './ui/fontBump';
import './styles.css';
import './ui/glass.css';
import './ui/morph.css';

// 관리자 대시보드 안에서는 PC 화면에 맞게 작은 글씨를 1px 키운다
if (new URLSearchParams(location.search).get('embed') === 'admin') bumpFonts();

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);

// 오프라인·저대역 대비: 앱과 지도 타일을 단말에 저장한다 (운영 빌드만)
if (import.meta.env.PROD && 'serviceWorker' in navigator && !new URLSearchParams(location.search).has('embed')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => { /* HTTP 접속 등에서는 등록 불가 — 온라인 전용으로 동작 */ });
  });
}
