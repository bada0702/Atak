#!/bin/sh
# 목적  : ATHENA Mobile 게이트웨이를 Linux에서 백그라운드로 기동한다 (start.bat의 Linux판).
# 사용법: ./start.sh
#         ATHENA_V4_DIR=/경로/athena_v4 ./start.sh   # ATHENA v4 위치 지정 (기본: ../athena_v4)
#         MOBILE_PORT=5101 ./start.sh                # 포트 변경
# 권한  : 일반 사용자. 방화벽 규칙은 건드리지 않는다 (필요 시 안내만 출력).
# 참고  : Python 가상환경이 없으면 gateway/.venv 를 만들고 pip 로 의존성을 설치한다 (최초 1회, 네트워크 필요).

PROJ=$(cd "$(dirname "$0")" && pwd) || exit 1
GW="$PROJ/gateway"
PORT=${MOBILE_PORT:-5101}
PID_FILE="$GW/data/gateway.pid"
LOG_FILE="$GW/data/gateway.log"
V4=${ATHENA_V4_DIR:-$PROJ/../athena_v4}

# 지정 포트가 로컬에서 열려 있으면 0
listening() {
    "$PY" -c 'import socket, sys
s = socket.socket()
s.settimeout(1)
sys.exit(0 if s.connect_ex(("127.0.0.1", int(sys.argv[1]))) == 0 else 1)' "$1"
}

echo "======================================================"
echo "   ATHENA Mobile 시작"
echo "======================================================"
echo

# Python 선택: ATHENA v4 venv -> gateway/.venv (없으면 생성)
if [ -x "$V4/venv/bin/python" ]; then
    PY="$V4/venv/bin/python"
else
    PY="$GW/.venv/bin/python"
    if [ ! -x "$PY" ]; then
        if ! command -v python3 >/dev/null 2>&1; then
            echo "[오류] python3 를 찾을 수 없습니다."
            exit 1
        fi
        echo "[준비] Python 가상환경 생성 및 의존성 설치 (최초 1회)..."
        python3 -m venv "$GW/.venv" \
            && "$PY" -m pip install -q -r "$GW/requirements.txt" \
            || { echo "[오류] 가상환경 준비 실패. python3-venv 패키지와 네트워크(pip)를 확인하세요."; rm -rf "$GW/.venv"; exit 1; }
    fi
fi

# 1. ATHENA v4 본체(5001) 연결 상태 확인 (모바일만 단독 실행)
if listening 5001; then
    echo "[1/4] ATHENA v4 본체 연결 확인 [포트 5001, 실시간 본체 WebSocket 수신]"
elif [ -d "$V4" ]; then
    echo "[1/4] ATHENA v4 본체 미실행 -> $V4 직접 연동 모드로 가동"
else
    echo "[1/4] ATHENA v4 본체 미실행, $V4 도 없습니다. 본체가 켜지면 자동으로 연결됩니다."
    echo "       (ATHENA v4 위치 지정: ATHENA_V4_DIR=/경로/athena_v4 ./start.sh)"
fi
[ -d "$V4" ] && export ATHENA_V4_DIR="$V4"

# 2. 모바일 게이트웨이 DB 및 admin 계정 확인
if [ -f "$GW/data/mobile.db" ]; then
    echo "[2/4] 모바일 데이터베이스 확인 완료"
else
    echo "[2/4] 모바일 데이터베이스가 없습니다. 계정을 초기화합니다..."
    if (cd "$GW" && echo admin | "$PY" -m gateway.admin seed-demo --password-stdin >/dev/null 2>&1); then
        echo "       계정 생성 완료 [admin / admin]"
    else
        echo "[오류] 계정 초기화 실패: cd gateway && $PY -m gateway.admin seed-demo"
        exit 1
    fi
fi

# 3. 앱 빌드 산출물 확인
if [ -f "$PROJ/app/dist/index.html" ]; then
    echo "[3/4] 앱 빌드(app/dist) 확인 완료"
else
    echo "[3/4] [경고] app/dist 가 없습니다. 먼저 빌드하세요: cd app && npm install && npm run build"
fi

# 4. 모바일 게이트웨이 기동 (인증서가 있으면 HTTPS)
SCHEME=http
if [ -n "$MOBILE_TLS_CERT" ] && [ -n "$MOBILE_TLS_KEY" ]; then
    SCHEME=https
elif [ -f "$V4/backend_new/certs/cert.pem" ] && [ -f "$V4/backend_new/certs/key.pem" ]; then
    export MOBILE_TLS_CERT="$V4/backend_new/certs/cert.pem"
    export MOBILE_TLS_KEY="$V4/backend_new/certs/key.pem"
    SCHEME=https
else
    # 인증서가 없으면 자체 서명 인증서를 만든다 (휴대폰 GPS 는 HTTPS 에서만 동작).
    # gateway/data 는 .gitignore 대상이라 개인키가 커밋되지 않는다.
    CERT_DIR="$GW/data/certs"
    if [ ! -f "$CERT_DIR/cert.pem" ] || [ ! -f "$CERT_DIR/key.pem" ]; then
        if command -v openssl >/dev/null 2>&1; then
            SAN="DNS:localhost,IP:127.0.0.1"
            for A in $(hostname -I 2>/dev/null); do
                case "$A" in *:*) ;; *) SAN="$SAN,IP:$A" ;; esac
            done
            mkdir -p "$CERT_DIR"
            if openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
                -keyout "$CERT_DIR/key.pem" -out "$CERT_DIR/cert.pem" \
                -subj "/CN=ATHENA Mobile" -addext "subjectAltName=$SAN" >/dev/null 2>&1; then
                chmod 600 "$CERT_DIR/key.pem"
                echo "[준비] 자체 서명 인증서 생성: $CERT_DIR ($SAN)"
            else
                rm -f "$CERT_DIR/cert.pem" "$CERT_DIR/key.pem"
                echo "[경고] 자체 서명 인증서 생성 실패 -> HTTP 로 기동합니다."
            fi
        else
            echo "[경고] openssl 이 없어 인증서를 만들 수 없습니다 -> HTTP 로 기동합니다."
        fi
    fi
    if [ -f "$CERT_DIR/cert.pem" ] && [ -f "$CERT_DIR/key.pem" ]; then
        export MOBILE_TLS_CERT="$CERT_DIR/cert.pem"
        export MOBILE_TLS_KEY="$CERT_DIR/key.pem"
        SCHEME=https
    fi
fi

if listening "$PORT"; then
    echo "[4/4] 모바일 게이트웨이가 이미 실행 중입니다 [포트 $PORT]"
else
    echo "[4/4] 모바일 게이트웨이 시작... [포트 $PORT]"
    mkdir -p "$GW/data"
    cd "$GW" || exit 1
    nohup "$PY" -m gateway --port "$PORT" >"$LOG_FILE" 2>&1 &
    echo $! >"$PID_FILE"
    COUNT=0
    until listening "$PORT"; do
        if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
            echo "[오류] 게이트웨이가 기동 중 종료되었습니다. 로그: $LOG_FILE"
            tail -n 20 "$LOG_FILE"
            rm -f "$PID_FILE"
            exit 1
        fi
        COUNT=$((COUNT + 1))
        if [ "$COUNT" -ge 15 ]; then
            echo "[경고] 준비 시간 초과 [포트 $PORT]. 로그를 확인하세요: $LOG_FILE"
            break
        fi
        sleep 1
    done
    [ "$COUNT" -lt 15 ] && echo "       모바일 게이트웨이 준비 완료 [포트 $PORT]"
fi

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
[ -n "$IP" ] || IP="<서버IP>"

echo
echo "======================================================"
echo "   ATHENA Mobile 실행 완료"
echo "======================================================"
echo " [단말 접속 주소 안내]"
echo "  - 로컬 접속   : $SCHEME://localhost:$PORT/"
echo "  - 모바일 기기 : $SCHEME://$IP:$PORT/"
[ "$SCHEME" = http ] && echo "    (주의: HTTP 에서는 휴대폰 GPS 를 쓸 수 없습니다. MOBILE_TLS_CERT / MOBILE_TLS_KEY 를 지정하세요)"
echo "  - 외부에서 접속이 안 되면 방화벽에서 $PORT/tcp 를 허용하세요 (예: sudo ufw allow $PORT/tcp)"
echo
echo " [로그인 계정 안내]"
echo "  - 아이디 : admin   (비밀번호: admin)"
echo "  - 기타   : haesong, k2, k3 (비밀번호: admin)"
echo
echo " 로그 : $LOG_FILE"
echo " 종료 : ./stop.sh"
echo "======================================================"
