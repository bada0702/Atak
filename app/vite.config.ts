import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 개발 서버는 게이트웨이(5101)로 API·타일·WebSocket 을 넘긴다.
// 운영에서는 게이트웨이가 dist 를 직접 제공하므로 같은 주소 하나로 끝난다.
const GATEWAY = process.env.MOBILE_GATEWAY || 'http://127.0.0.1:5101';

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5180,
    proxy: {
      '/api': GATEWAY,
      '/tiles': GATEWAY,
      '/ws': { target: GATEWAY.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: {
    chunkSizeWarningLimit: 1500,
    // 단말 앱(/) 과 관리자 대시보드(/admin/) 두 화면을 함께 만든다
    rolldownOptions: { input: { main: 'index.html', admin: 'admin/index.html' } },
  },
});
