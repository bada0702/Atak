#!/bin/sh
# 목적  : ATHENA Mobile Android 앱(APK)을 만든다. 앱은 게이트웨이 화면을 불러오고,
#         화면이 꺼져도 백그라운드에서 내 위치를 계속 보고한다.
# 사용법: ATHENA_KEYSTORE_PASS=<서명키 비밀번호> ./build_apk.sh
#         GATEWAY_URL=https://<게이트웨이IP>:5101 ...   # 앱 첫 실행 때 주소 칸의 기본값 (선택)
#         ATHENA_KEYSTORE=<경로>                        # 서명 키 위치 (기본: ~/.athena/athena-release.jks)
#         GATEWAY_ALLOW_ANY_HOST=1                      # (권장하지 않음) 인증서 호스트 이름 검증을 끄는 명시적 설정
#         서명 키가 없으면 새로 만든다. 키를 잃어버리면 설치된 앱을 업데이트할 수 없으니 따로 백업한다.
# 권한  : 일반 사용자. JDK 21 과 Android SDK(ANDROID_HOME, 기본 /opt/android-sdk)가 필요하다.
# 참고  : 최초 빌드 때 Gradle 이 의존성을 내려받는다 (네트워크 필요).
#         게이트웨이 주소는 앱에서 입력·변경한다. APK 에는 게이트웨이 전용 CA(gateway/data/certs/ca.pem)만 들어가고,
#         게이트웨이가 켤 때마다 지금 IP 로 인증서를 발급하므로 IP 가 바뀌어도 다시 빌드하지 않는다.
# 결과  : app/dist/athena-mobile.apk  → 폰에서 https://<게이트웨이>/athena-mobile.apk 로 받는다.

PROJ=$(cd "$(dirname "$0")" && pwd) || exit 1
APP="$PROJ/app"
export ANDROID_HOME=${ANDROID_HOME:-/opt/android-sdk}

# 게이트웨이 전용 CA (start.sh 가 처음 켤 때 만든다)
CA="$PROJ/gateway/data/certs/ca.pem"
if [ ! -f "$CA" ]; then
    echo "[오류] 게이트웨이 CA 가 없습니다: $CA  (먼저 ./start.sh 를 한 번 실행하세요)"
    exit 1
fi
# 앱 리소스(strings)에 그대로 들어가므로 따옴표·역슬래시는 받지 않는다
case $GATEWAY_URL in
    *[\'\"\\]*) echo "[오류] GATEWAY_URL 에 따옴표나 역슬래시를 넣을 수 없습니다: $GATEWAY_URL"; exit 1 ;;
esac
ALLOW_ANY_HOST=${GATEWAY_ALLOW_ANY_HOST:-0}
case "$ALLOW_ANY_HOST" in
    1|true|TRUE|yes) ALLOW_ANY_HOST=1 ;;
    *) ALLOW_ANY_HOST=0 ;;
esac
echo "게이트웨이 CA : $CA"
echo "기본 주소     : ${GATEWAY_URL:-(없음 — 앱 첫 실행 때 입력)}"
if [ "$ALLOW_ANY_HOST" = 1 ]; then
    echo "TLS 검증        : 경고 — 호스트 이름 검증을 끕니다 (GATEWAY_ALLOW_ANY_HOST=1)"
else
    echo "TLS 검증        : 호스트 이름 검증 켜짐 (서버 인증서 SAN 에 접속 IP·도메인이 있어야 함)"
fi

RES="$APP/android/app/src/main/res"
mkdir -p "$RES/raw" "$RES/xml" "$RES/values" || exit 1
rm -f "$RES/raw/gateway_cert.pem"   # 이전 방식(서버 인증서 고정)의 잔재
cp "$CA" "$RES/raw/gateway_ca.pem" || exit 1

# 주소를 미리 알 수 없으므로 모든 주소에서 시스템 인증서 + 게이트웨이 CA 를 믿는다
cat > "$RES/xml/network_security_config.xml" <<EOF || exit 1
<?xml version="1.0" encoding="utf-8"?>
<!-- build_apk.sh 가 생성한다 (커밋하지 않음) -->
<network-security-config>
    <base-config>
        <trust-anchors>
            <certificates src="system" />
            <certificates src="@raw/gateway_ca" />
        </trust-anchors>
    </base-config>
</network-security-config>
EOF

# 첫 실행 주소 칸의 기본값 (XML 특수문자 이스케이프)
DEF=$(printf '%s' "$GATEWAY_URL" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')
cat > "$RES/values/gateway.xml" <<EOF || exit 1
<?xml version="1.0" encoding="utf-8"?>
<!-- build_apk.sh 가 생성한다 (내부망 주소가 들어가므로 커밋하지 않음) -->
<resources>
    <string name="default_gateway_url" translatable="false">$DEF</string>
    <string name="gateway_allow_any_host" translatable="false">$ALLOW_ANY_HOST</string>
</resources>
EOF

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
echo "       폰에서 https://<게이트웨이>:5101/athena-mobile.apk 를 열어 설치하고, 첫 실행 때 게이트웨이 주소를 입력하세요."
