#!/bin/sh
# 목적  : 게이트웨이 전용 CA 를 (없을 때만) 만들고, 그 CA 로 지금 IP 용 서버 인증서를 새로 발급한다.
#         앱(APK)에는 CA 만 들어가므로, 게이트웨이 IP 가 바뀌어도 다시 켜기만 하면 앱이 그대로 접속한다.
# 사용법: sh issue_cert.sh <인증서 폴더> [IP ...]
#         IP 를 주지 않으면 hostname -I 의 IPv4 를 모두 넣는다 (localhost·127.0.0.1 은 항상 포함).
# 권한  : 일반 사용자. 폴더에 쓰기 권한이 필요하다. 개인키는 600 으로 만든다.
# 결과  : ca.pem · ca-key.pem (처음 한 번) · cert.pem · key.pem (매번)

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

# 서버 인증서: 켤 때마다 지금 IP 로 다시 발급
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
