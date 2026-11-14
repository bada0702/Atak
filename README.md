# ATHENA Mobile

개인·소부대용 ATHENA 단말입니다. ATHENA의 지도와 표적을 LTE·위성망으로 받아 봅니다.

- `gateway/`: 모바일 게이트웨이 (Python FastAPI). 인증, 제대·작전구역 필터, 변경분 전송, 지도 타일 중계를 맡습니다.
- `app/`: 단말 앱 (React + MapLibre PWA). 화면은 ATHENA와 같은 글래스모피즘입니다.
- `docs/DESIGN.md`: 설계와 단계별 계획.

## 실행

### 원클릭 실행 (ATHENA Mobile 전용)
```bash
start.bat        # ATHENA Mobile 게이트웨이 및 브라우저 실행 (ATHENA v4 본체는 실행하지 않고 연동 대기)
stop.bat         # ATHENA Mobile 게이트웨이 종료
```
- **로그인 계정**:
  - `admin` (비밀번호: `admin`) : 관리자 / 기함 지휘통제
  - `haesong`, `k2`, `k3` (비밀번호: `admin`)
- 스마트폰 접속: `https://<PC_IP>:5101/` (GPS 연동을 위해 ATHENA 개발용 인증서 자동 적용)
- ATHENA v4 연동: `https://127.0.0.1:5001` (ATHENA v4 본체가 켜지면 자동으로 실시간 실제 데이터 수신)

### 수동 단계별 실행
```bash
cd gateway
pip install -r requirements-dev.txt      # ATHENA venv 를 써도 됩니다
python -m gateway.admin seed-demo         # 데모 편성(기함 해송·K-2·K-3)과 계정 haesong·k2·k3, 비밀번호 입력
# 또는 직접 편성
python -m gateway.admin add-unit --id K2 --name "고속정 K-2" --echelon vessel --callsign "갈매기 1" --ao 37.40,125.97,30
python -m gateway.admin add-user --username k2 --name "K-2 정장" --unit K2 --role leader
python -m gateway.admin set-ao --id HAESONG --ao 37.40,125.97,30   # 작전구역 변경 (--clear 면 제한 없음)
```

### 2. 앱 빌드
```bash
cd app
npm install
npm run build        # app/dist — 게이트웨이가 그대로 제공
```

### 3. 게이트웨이 실행
```bash
cd gateway
# ATHENA 본체(기본 https://127.0.0.1:5001)에 붙는다
python -m gateway --port 5101
# 휴대폰에서 GPS 를 쓰려면 HTTPS 필요 (ATHENA 인증서를 써도 된다)
MOBILE_TLS_CERT=../../athena_v4/backend_new/certs/cert.pem MOBILE_TLS_KEY=../../athena_v4/backend_new/certs/key.pem python -m gateway
```
휴대폰에서 `https://<서버IP>:5101`에 접속하고 로그인합니다. 홈 화면에 추가하면 앱처럼 실행됩니다.

### ATHENA 없이 개발하기
```bash
python gateway/tools/fake_athena.py --port 5901                # 움직이는 표적 + 실제 MBTiles 지도
ATHENA_URL=http://127.0.0.1:5901 python -m gateway --port 5101
cd app && npm run dev                                          # http://localhost:5180 (게이트웨이로 프록시)
```

### 환경변수
| 변수 | 기본값 | 설명 |
|---|---|---|
| `ATHENA_URL` | `https://127.0.0.1:5001` | ATHENA 본체 주소 |
| `ATHENA_VERIFY_TLS` | `0` | ATHENA 인증서 검증 (자체 서명이면 0) |
| `MOBILE_DATA_DIR` | `gateway/data` | 계정 DB, 서명 키, 타일 캐시 |
| `MOBILE_TOKEN_TTL_HOURS` | `12` | 로그인 유지 시간 |
| `MOBILE_TLS_CERT` / `MOBILE_TLS_KEY` | 없음 | HTTPS 인증서 |

### 단말 분실 시
```bash
python -m gateway.admin revoke --username k2    # 발급된 토큰 모두 무효, 접속 중이면 30초 안에 끊김
python -m gateway.admin disable --username k2   # 계정 정지
```

## 테스트
```bash
cd gateway && python -m pytest
cd app && npm run build      # 타입 검사 포함
```
