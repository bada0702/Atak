#!/bin/sh
# 목적  : ATHENA Mobile Android 앱(APK)을 만든다. 앱은 게이트웨이 화면을 불러오고,
#         화면이 꺼져도 백그라운드에서 내 위치를 계속 보고한다.
# 사용법: ./build_apk.sh
#         GATEWAY_URL=https://<게이트웨이IP>:5101 ./build_apk.sh   # 주소 지정 (기본: 이 PC 첫 IP)
# 권한  : 일반 사용자. JDK 21 과 Android SDK(ANDROID_HOME, 기본 /opt/android-sdk)가 필요하다.
# 참고  : 최초 빌드 때 Gradle 이 의존성을 내려받는다 (네트워크 필요).
#         게이트웨이 주소·인증서는 APK 안에 들어간다. 주소나 인증서가 바뀌면 다시 빌드해야 한다.
# 결과  : app/dist/athena-mobile.apk  → 폰에서 https://<게이트웨이>/athena-mobile.apk 로 받는다.

PROJ=$(cd "$(dirname "$0")" && pwd) || exit 1
APP="$PROJ/app"
V4=${ATHENA_V4_DIR:-$PROJ/../athena_v4}
export ANDROID_HOME=${ANDROID_HOME:-/opt/android-sdk}

# 게이트웨이 주소 (start.sh 와 같은 포트 기본값)
if [ -z "$GATEWAY_URL" ]; then
    IP=$(hostname -I 2>/dev/null | awk '{print $1}')
    GATEWAY_URL="https://$IP:${MOBILE_PORT:-5101}"
fi
export GATEWAY_URL

# 게이트웨이 인증서 (start.sh 와 같은 순서로 찾는다)
CERT=$MOBILE_TLS_CERT
[ -z "$CERT" ] && [ -f "$V4/backend_new/certs/cert.pem" ] && CERT="$V4/backend_new/certs/cert.pem"
[ -z "$CERT" ] && CERT="$PROJ/gateway/data/certs/cert.pem"
if [ ! -f "$CERT" ]; then
    echo "[오류] 게이트웨이 인증서가 없습니다: $CERT  (먼저 ./start.sh 로 게이트웨이를 HTTPS 로 띄우세요)"
    exit 1
fi

echo "게이트웨이: $GATEWAY_URL"
echo "인증서    : $CERT"

RAW="$APP/android/app/src/main/res/raw"
mkdir -p "$RAW" && cp "$CERT" "$RAW/gateway_cert.pem" || exit 1

cd "$APP" || exit 1
# 게이트웨이가 dist 를 제공하므로 웹도 함께 다시 빌드한다 (앱 전용 코드 포함)
npm run build || exit 1
npx cap sync android || exit 1
(cd android && ./gradlew --no-daemon -q assembleDebug) || exit 1

cp android/app/build/outputs/apk/debug/app-debug.apk dist/athena-mobile.apk || exit 1
echo
echo "[완료] $APP/dist/athena-mobile.apk"
echo "       폰에서 $GATEWAY_URL/athena-mobile.apk 를 열어 설치하세요."
