import type { CapacitorConfig } from '@capacitor/cli';

// 앱은 게이트웨이가 제공하는 화면을 그대로 불러온다 (웹과 같은 코드·같은 주소).
// 게이트웨이 주소는 내부망 정보라 코드에 두지 않고 빌드할 때 넣는다: ../build_apk.sh 참고
const url = process.env.GATEWAY_URL;

const config: CapacitorConfig = {
  appId: 'com.athena.mobile',
  appName: 'ATHENA Mobile',
  webDir: 'dist',
  server: url ? { url } : undefined,
  android: {
    // 백그라운드 5분 뒤 위치 갱신이 멈추는 문제 회피 (background-geolocation 플러그인 권장)
    useLegacyBridge: true,
  },
};

export default config;
