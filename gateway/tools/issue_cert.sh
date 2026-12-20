#!/bin/sh
# 목적  : 게이트웨이 전용 CA 를 (없을 때만) 만들고, 그 CA 로 지금 IP 용 서버 인증서를 발급한다 (IP 가 그대로면 유지).
#         앱(APK)에는 CA 만 들어가므로, 게이트웨이 IP 가 바뀌어도 다시 켜기만 하면 앱이 그대로 접속한다.
# 사용법: sh issue_cert.sh <인증서 폴더> [IP ...]
#         IP 를 주지 않으면 hostname -I 의 IPv4 를 모두 넣는다 (localhost·127.0.0.1 은 항상 포함).
#         DDNS·도메인으로도 접속한다면 MOBILE_TLS_HOSTNAMES="atak.example.com,host.iptime.org" 로 DNS 이름을 넣는다.
#         (APK 의 WebView 는 기본으로 접속 호스트가 인증서 SAN 에 있어야 통과시킨다)
# 권한  : 일반 사용자. 폴더에 쓰기 권한이 필요하다. 개인키는 600 으로 만든다.
# 결과  : ca.pem · ca-key.pem (처음 한 번) · cert.pem · key.pem (IP 가 바뀌거나 만료 임박 때)

DIR=$1
if [ -z "$DIR" ]; then
    echo "사용법: sh issue_cert.sh <인증서 폴더> [IP ...]" >&2
    exit 1
fi
shift
if ! command -v openssl >/dev/null 2>&1; then
    echo "openssl 이 없어 인증서를 만들 수 없습니다" >&2
    exit 1
fi
mkdir -p "$DIR" || exit 1
umask 077

[ $# -eq 0 ] && set -- $(hostname -I 2>/dev/null)
SAN="DNS:localhost,IP:127.0.0.1"
for A in "$@"; do
    case "$A" in
        *:*|127.0.0.1) ;;              # IPv6 는 빼고, 127.0.0.1 은 이미 넣었다
        *) SAN="$SAN,IP:$A" ;;
    esac
done
# 추가 DNS 이름 (예: DDNS 주소). openssl 설정에 그대로 들어가므로 허용 문자만 받는다
if [ -n "${MOBILE_TLS_HOSTNAMES:-}" ]; then
    for H in $(printf '%s' "$MOBILE_TLS_HOSTNAMES" | tr ',' ' '); do
        case "$H" in
            ''|*[!A-Za-z0-9._-]*) echo "잘못된 MOBILE_TLS_HOSTNAMES 항목: $H" >&2; exit 1 ;;
            *) case ",$SAN," in *",DNS:$H,"*) ;; *) SAN="$SAN,DNS:$H" ;; esac ;;
        esac
    done
fi

TMP=$(mktemp -d) || exit 1
trap 'rm -rf "$TMP"' EXIT

# CA: 이미 있으면 그대로 둔다 (바뀌면 설치된 앱이 모두 접속하지 못한다)
if [ ! -f "$DIR/ca.pem" ] || [ ! -f "$DIR/ca-key.pem" ]; then
    cat > "$TMP/ca.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3_ca
prompt = no
[dn]
CN = ATHENA Mobile CA
[v3_ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
EOF
    openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -config "$TMP/ca.cnf" \
        -keyout "$TMP/ca-key.pem" -out "$TMP/ca.pem" >/dev/null 2>&1 \
        || { echo "CA 생성 실패" >&2; exit 1; }
    mv "$TMP/ca-key.pem" "$DIR/ca-key.pem" && mv "$TMP/ca.pem" "$DIR/ca.pem" || exit 1
    chmod 600 "$DIR/ca-key.pem"
    chmod 644 "$DIR/ca.pem"
fi

# 서버 인증서: 지금 것이 쓸 만하면 그대로 둔다.
# 브라우저는 자체 서명 경고를 '무시하고 진행'한 인증서만 기억하므로, 재시작마다 바꾸면 휴대폰이 통신 두절된다.
# 다시 발급하는 경우: 없음 · CA 서명 아님 · 30일 안에 만료 · 지금 IP 중 하나라도 SAN 에 없음
keep=0
if [ -f "$DIR/cert.pem" ] && [ -f "$DIR/key.pem" ] \
    && openssl verify -CAfile "$DIR/ca.pem" "$DIR/cert.pem" >/dev/null 2>&1 \
    && openssl x509 -in "$DIR/cert.pem" -noout -checkend 2592000 >/dev/null 2>&1; then
    HAVE=$(openssl x509 -in "$DIR/cert.pem" -noout -ext subjectAltName 2>/dev/null | tr -d ' \n'),
    keep=1
    for A in $(echo "$SAN" | tr ',' ' '); do
        A=${A#IP:}
        A=${A#DNS:}
        case "$HAVE" in
            *"IPAddress:$A,"*|*"DNS:$A,"*) ;;
            *) keep=0 ;;
        esac
    done
fi
if [ "$keep" = 1 ]; then
    echo "인증서 유지: $DIR ($SAN)"
    exit 0
fi

cat > "$TMP/srv.cnf" <<EOF
basicConstraints = CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = $SAN
authorityKeyIdentifier = keyid
EOF
openssl req -new -newkey rsa:2048 -nodes -subj "/CN=ATHENA Mobile" \
    -keyout "$TMP/key.pem" -out "$TMP/srv.csr" >/dev/null 2>&1 \
    && openssl x509 -req -in "$TMP/srv.csr" -CA "$DIR/ca.pem" -CAkey "$DIR/ca-key.pem" \
        -set_serial "$(date +%s)$$" -days 825 -extfile "$TMP/srv.cnf" -out "$TMP/cert.pem" >/dev/null 2>&1 \
    || { echo "서버 인증서 발급 실패" >&2; exit 1; }
mv "$TMP/key.pem" "$DIR/key.pem" && mv "$TMP/cert.pem" "$DIR/cert.pem" || exit 1
chmod 600 "$DIR/key.pem"
chmod 644 "$DIR/cert.pem"
echo "인증서 발급: $DIR ($SAN)"
