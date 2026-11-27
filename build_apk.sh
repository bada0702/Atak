#!/bin/sh
# 목적  : ATHENA Mobile Android 앱(APK)을 만든다. 앱은 게이트웨이 화면을 불러오고,
#         화면이 꺼져도 백그라운드에서 내 위치를 계속 보고한다.
# 사용법: ATHENA_KEYSTORE_PASS=<서명키 비밀번호> ./build_apk.sh
#         GATEWAY_URL=https://<게이트웨이IP>:5101 ...   # 주소 지정 (기본: 이 PC 첫 IP)
#         ATHENA_KEYSTORE=<경로>                        # 서명 키 위치 (기본: ~/.athena/athena-release.jks)
#         서명 키가 없으면 새로 만든다. 키를 잃어버리면 설치된 앱을 업데이트할 수 없으니 따로 백업한다.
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

# 인증서에 접속 주소가 없으면 앱의 네이티브 통신(화면 로드·백그라운드 전송)이 조용히 실패하므로 미리 막는다
HOST=$(echo "$GATEWAY_URL" | sed -e 's#^[A-Za-z]*://##' -e 's#[:/].*$##')
if [ -z "$HOST" ]; then
    echo "[오류] GATEWAY_URL 에서 주소를 읽지 못했습니다: $GATEWAY_URL  (GATEWAY_URL 을 직접 지정하세요)"
    exit 1
fi
case $HOST in
    *[!0-9.]*) CHK=-checkhost ;;
    *) CHK=-checkip ;;
esac
if ! openssl x509 -in "$CERT" -noout $CHK "$HOST" 2>/dev/null | grep -q 'does match'; then
    echo "[오류] 인증서에 $HOST 가 들어 있지 않습니다 (SAN). 이 주소로 인증서를 다시 만드세요."
    exit 1
fi

# 서명 키 (저장소 밖. 없으면 새로 만든다)
if [ -z "$ATHENA_KEYSTORE_PASS" ]; then
    echo "[오류] ATHENA_KEYSTORE_PASS 에 서명 키 비밀번호를 넣어 실행하세요."
    exit 1
fi
ATHENA_KEYSTORE=${ATHENA_KEYSTORE:-$HOME/.athena/athena-release.jks}
export ATHENA_KEYSTORE ATHENA_KEYSTORE_PASS
if [ ! -f "$ATHENA_KEYSTORE" ]; then
    echo "서명 키를 새로 만듭니다: $ATHENA_KEYSTORE  (꼭 백업하세요)"
    mkdir -p "$(dirname "$ATHENA_KEYSTORE")" && chmod 700 "$(dirname "$ATHENA_KEYSTORE")" || exit 1
    keytool -genkeypair -keystore "$ATHENA_KEYSTORE" -alias athena -keyalg RSA -keysize 3072 -validity 10000 \
        -dname "CN=ATHENA Mobile" -storepass:env ATHENA_KEYSTORE_PASS -keypass:env ATHENA_KEYSTORE_PASS || exit 1
    chmod 600 "$ATHENA_KEYSTORE"
fi

RAW="$APP/android/app/src/main/res/raw"
mkdir -p "$RAW" && cp "$CERT" "$RAW/gateway_cert.pem" || exit 1

# 게이트웨이 인증서는 게이트웨이 주소에만 신뢰한다 (다른 호스트는 시스템 인증서만)
XML="$APP/android/app/src/main/res/xml"
mkdir -p "$XML" && cat > "$XML/network_security_config.xml" <<EOF || exit 1
<?xml version="1.0" encoding="utf-8"?>
<!-- build_apk.sh 가 생성한다 (게이트웨이 주소가 들어가므로 커밋하지 않음) -->
<network-security-config>
    <domain-config>
        <domain includeSubdomains="false">$HOST</domain>
        <trust-anchors>
            <certificates src="system" />
            <certificates src="@raw/gateway_cert" />
        </trust-anchors>
    </domain-config>
</network-security-config>
EOF

cd "$APP" || exit 1
# 게이트웨이가 dist 를 제공하므로 웹도 함께 다시 빌드한다 (앱 전용 코드 포함)
npm run build || exit 1
npx cap sync android || exit 1
# 배포는 release(디버깅 불가) 서명 빌드로 한다
(cd android && sh ./gradlew --no-daemon -q assembleRelease) || exit 1

# public 에도 두어야 이후 웹을 다시 빌드해도(vite 가 dist 를 비움) dist 에 다시 들어간다
cp android/app/build/outputs/apk/release/app-release.apk public/athena-mobile.apk || exit 1
cp public/athena-mobile.apk dist/athena-mobile.apk || exit 1
echo
echo "[완료] $APP/dist/athena-mobile.apk"
echo "       폰에서 $GATEWAY_URL/athena-mobile.apk 를 열어 설치하세요."
