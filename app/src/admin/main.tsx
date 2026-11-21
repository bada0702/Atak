import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// 글꼴은 번들에 포함 (폐쇄망)
import '@fontsource/ibm-plex-sans-kr/400.css';
import '@fontsource/ibm-plex-sans-kr/600.css';
import '@fontsource/share-tech-mono/400.css';
import '@fontsource/barlow-condensed/500.css';
import '@fontsource/barlow-condensed/600.css';
import '@fontsource/barlow-condensed/700.css';
import AdminApp from './AdminApp';
import './admin.css';

createRoot(document.getElementById('root')!).render(<StrictMode><AdminApp /></StrictMode>);
