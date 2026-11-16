#!/bin/sh
# 목적  : start.sh 로 띄운 ATHENA Mobile 게이트웨이를 종료한다 (stop.bat의 Linux판).
# 사용법: ./stop.sh
# 권한  : 게이트웨이를 기동한 사용자 (또는 root).
# 참고  : PID 파일에 기록된 프로세스가 게이트웨이(-m gateway)일 때만 종료한다.

PROJ=$(cd "$(dirname "$0")" && pwd) || exit 1
PID_FILE="$PROJ/gateway/data/gateway.pid"

echo "======================================================"
echo "   ATHENA Mobile 종료"
echo "======================================================"

if [ ! -f "$PID_FILE" ]; then
    echo "실행 중인 게이트웨이가 없습니다 (PID 파일 없음: $PID_FILE)."
    exit 0
fi

PID=$(cat "$PID_FILE")
ARGS=$(ps -p "$PID" -o args= 2>/dev/null)
case "$ARGS" in
    *"-m gateway"*)
        echo "종료 대상: PID $PID ($ARGS)"
        kill "$PID"
        COUNT=0
        while kill -0 "$PID" 2>/dev/null; do
            COUNT=$((COUNT + 1))
            if [ "$COUNT" -ge 10 ]; then
                echo "정상 종료되지 않아 강제 종료합니다."
                kill -9 "$PID"
                break
            fi
            sleep 1
        done
        echo "ATHENA Mobile 게이트웨이가 종료되었습니다."
        ;;
    *)
        echo "PID $PID 는 게이트웨이가 아니거나 이미 종료되었습니다. PID 파일만 정리합니다."
        ;;
esac
rm -f "$PID_FILE"
