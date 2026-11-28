// Android 앱(Capacitor)으로 실행될 때만 쓰는 기능.
// 브라우저의 watchPosition 은 화면이 꺼지거나 앱이 뒤로 가면 멈추므로,
// 앱에서는 포그라운드 서비스로 도는 백그라운드 위치 플러그인을 쓴다.
import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import type { BackgroundGeolocationPlugin, Location } from '@capacitor-community/background-geolocation';

export const isNative = Capacitor.isNativePlatform();

const BackgroundGeolocation = registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation');

/**
 * 위치 감시 시작. 해제 함수를 돌려준다.
 * background=false 면 앱이 화면에 있을 때만 위치를 받는다 (포그라운드 서비스·알림 없음).
 */
export function watchNative(background: boolean, onFix: (l: Location) => void, onError: (msg: string) => void): () => void {
  let id: string | null = null;
  let stopped = false;
  BackgroundGeolocation.addWatcher(
    {
      // 이 값이 있어야 백그라운드에서도 위치가 온다 (상단 알림으로 표시됨). 공유 중일 때만 넣는다
      ...(background ? { backgroundTitle: 'ATHENA 위치 공유 중', backgroundMessage: '팀에 내 위치를 보내고 있습니다' } : {}),
      requestPermissions: true,
      stale: false,
      distanceFilter: 0,
    },
    (loc, err) => {
      if (err) {
        if (err.code === 'NOT_AUTHORIZED') {
          onError('위치 권한이 거부되었습니다');
          if (window.confirm('위치 권한이 필요합니다. 설정을 열까요?')) void BackgroundGeolocation.openSettings();
        } else onError('위치를 잡는 중…');
        return;
      }
      if (loc) onFix(loc);
    },
  ).then(w => {
    if (stopped) void BackgroundGeolocation.removeWatcher({ id: w });
    else id = w;
  }).catch(() => {
    if (!stopped) onError('위치 추적을 시작하지 못했습니다');
  });
  return () => {
    stopped = true;
    if (id) void BackgroundGeolocation.removeWatcher({ id });
  };
}

/**
 * 백그라운드에서는 WebView 의 네트워크(WebSocket 포함)가 5분쯤 뒤 묶이므로 네이티브 HTTP 로 보낸다.
 * HTTP 상태 코드와 응답 본문을 돌려준다 (네트워크 오류는 status 0).
 */
export async function postNative(path: string, token: string, body: object = {}): Promise<{ status: number; data: unknown }> {
  try {
    const res = await CapacitorHttp.post({
      url: `${location.origin}${path}`,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      data: body,
    });
    return { status: res.status, data: res.data };
  } catch {
    return { status: 0, data: null };
  }
}

export async function postPosNative(token: string, body: object): Promise<number> {
  return (await postNative('/api/me/pos', token, body)).status;
}

/** 게이트웨이 주소 (MainActivity 의 GatewayAddress 플러그인). 앱이 아니면 null */
const GatewayAddress = registerPlugin<{ get(): Promise<{ url: string | null }>; change(): Promise<void> }>('GatewayAddress');

export async function gatewayAddress(): Promise<string | null> {
  if (!isNative) return null;
  try { return (await GatewayAddress.get()).url; } catch { return null; }
}

/** 주소 입력 창을 띄운다. 저장되면 앱 화면이 새 주소로 다시 열린다 (새 주소에서 다시 로그인). */
export async function changeGatewayAddress(): Promise<void> {
  if (isNative) await GatewayAddress.change();
}
