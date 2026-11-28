import type { CapacitorConfig } from '@capacitor/cli';

// 앱은 게이트웨이가 제공하는 화면을 그대로 불러온다 (웹과 같은 코드·같은 주소).
// 게이트웨이 주소는 앱이 실행 중에 정한다 (첫 실행·설정에서 입력, MainActivity 참고). 여기에는 넣지 않는다.
const config: CapacitorConfig = {
  appId: 'com.athena.mobile',
  appName: 'ATHENA Mobile',
  webDir: 'dist',
  android: {
    // 백그라운드 5분 뒤 위치 갱신이 멈추는 문제 회피 (background-geolocation 플러그인 권장)
    // MainActivity 가 같은 값으로 설정을 다시 만든다 — 바꾸면 거기도 함께 바꾼다
    useLegacyBridge: true,
  },
};

export default config;
