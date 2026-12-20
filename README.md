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
- **로그인 계정** (기본 비밀번호 없음 — DB 를 처음 만들 때 `start.sh`/`start.bat` 이 무작위 16자 초기 비밀번호를 만들어 화면에 **한 번만** 표시합니다):
  - `admin` : 관리자 / 기함 지휘통제
  - `haesong`, `k2`, `k3` : 지휘자
  - 로그인 후 반드시 비밀번호를 바꾸세요: `python -m gateway.admin passwd --username admin`
  - 역할 변경: `python -m gateway.admin set-role --username admin --role admin` (대원 member · 지휘자 leader · 관리자 admin)
- 스마트폰 접속: `https://<PC_IP>:5101/` (GPS 연동을 위해 HTTPS. `start.sh` 가 게이트웨이 전용 CA 로 인증서를 자동 발급)
- ATHENA v4 연동: `https://127.0.0.1:5001` (ATHENA v4 본체가 켜지면 자동으로 실시간 실제 데이터 수신)

### 수동 단계별 실행
```bash
cd gateway
pip install -r requirements-dev.txt      # ATHENA venv 를 써도 됩니다
python -m gateway.admin seed-demo --random-password  # 데모 편성과 계정, 무작위 초기 비밀번호를 한 번만 출력
python -m gateway.admin seed-demo         # (직접 정할 비밀번호는 8자 이상)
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
| `MOBILE_TOKEN_TTL_HOURS` | `12` | 로그인 유지 시간 (관리자 설정 허용 범위 1~72시간, 갱신 때마다 이전 토큰 폐기) |
| `MOBILE_TLS_CERT` / `MOBILE_TLS_KEY` | 없음 | HTTPS 인증서 |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | AI 참모가 묻는 Ollama 주소. 빈 값이면 AI 없이 상황 요약만. `localhost`·로컬/사설 IP 만 허용 |
| `MOBILE_AI_MODEL` | `OLLAMA_MODEL` 또는 `exaone3.5:2.4b` | AI 참모 모델. 자료가 밖으로 나가는 `*-cloud` 모델은 쓰지 마세요 |
| `MOBILE_AI_TIMEOUT_S` | `90` | AI 답을 기다리는 최대 시간 |
| `MOBILE_DEM_DIR` | `<ATHENA v4>/map/bathymetry` | 고도 격자 폴더. GEBCO `depth_i16.bin/.json`(약 460m) + `glo30/`(Copernicus 30m, 있으면 우선 — 등고선·3D) |
| `MOBILE_BUILDINGS_FILE` | `<MOBILE_DEM_DIR>/buildings.mbtiles` | 3D 건물 타일(국가 건물 자료). 없으면 3D 건물은 OSM 자료로 그림 |
| `MOBILE_TRAIL_DAYS` | `30` | 이동궤적을 게이트웨이 DB(`trail` 테이블)에 남겨 두는 기간(일) |
| `ITS_API_KEY` | 없음 | 공공 CCTV(국가교통정보센터 오픈API) 인증키. `gateway/.env` 에 `ITS_API_KEY=...` 로 두어도 됨 (커밋 금지). 인터넷 필요 |
| `MOBILE_ALLOW_EXTERNAL_APIS` | `0` | `1` 이면 기상(Open-Meteo)·CCTV(ITS) 외부 호출을 허용. 기본은 꺼짐(폐쇄망/OPSEC — 대원 위치 등이 외부로 나가지 않음) |

### 지형도 고도 자료 준비 (등고선)
지형도 바탕의 등고선은 30m 고도 자료(Copernicus GLO-30)가 있어야 제대로 나옵니다. 없으면 GEBCO(약 460m)로 그려져 거의 평평합니다.
원본 다운로드에 **인터넷이 필요**하므로 폐쇄망 반입 전에 인터넷 PC 에서 한 번 실행합니다.
```bash
pip install -r gateway/tools/requirements-dem.txt      # rasterio (이 도구에서만 씀)
python gateway/tools/build_dem.py --download --src <원본 보관 폴더> --out <MOBILE_DEM_DIR>   # 기본 범위 북위 33~43°, 동경 124~131°
```
- 결과는 `<MOBILE_DEM_DIR>/glo30/` (육지 칸 하나 약 15MB 압축). 바다 칸은 원본이 없어 건너뜁니다.
- 원본 GeoTIFF(칸 하나 약 20~45MB)는 지우지 말고 보관하세요 (ATAK 용 DTED 변환에 다시 씁니다).
- 고도 타일은 처음 요청될 때 만들어져 `gateway/data/tiles/dem2/` 에 쌓입니다 (단계 12 타일 하나 약 0.5초).

### 3D 건물 자료 준비 (국가 건물 자료)
OSM 지도에는 건물이 빠진 지역이 많아 3D 건물이 비어 보입니다. 국토교통부 **GIS건물통합정보**(층수 포함)로 채웁니다.
1. 인터넷 PC 에서 국가공간정보포털(또는 브이월드) 오픈마켓에 **로그인**해 GIS건물통합정보 시도별 SHP 를 받습니다 (자동 다운로드 없음).
2. 변환 (이 도구는 인터넷을 쓰지 않습니다):
```bash
pip install -r gateway/tools/requirements-buildings.txt
python gateway/tools/build_buildings.py --src <SHP 폴더> --out <MOBILE_DEM_DIR>/buildings.mbtiles [--src-crs EPSG:5186] [--encoding cp949]
```
- 높이는 원본 높이 → 지상층수 × 3m → 6m 순으로 정합니다. 높이·층수 필드를 못 찾으면 멈춥니다 (필드 이름은 `build_buildings.py` 의 `HEIGHT_FIELDS`·`FLOOR_FIELDS`).
- 결과 파일을 게이트웨이 PC 에 두고 다시 시작하면, 단말은 3D 에서 OSM 건물 대신 이 자료를 씁니다 (확대 14 부터).
- 이미 쓰는 파일을 바꿀 때는 게이트웨이를 멈추고 바꾸세요 (Windows 에서는 쓰는 중인 파일을 바꿀 수 없습니다). 변환이 실패하면 옛 파일은 그대로 남습니다.
- 자료를 다시 만들면 단말에 남은 옛 건물 타일이 계속 보일 수 있습니다. 단말에서 사이트 데이터를 지우거나 오프라인 지역을 다시 받으세요.

### ATAK 단말 연동 (CoT)
- 설정 → 연동 탭의 **COT · ATAK 연동** 에서 관리자가 켭니다 (기본 꺼짐). 기본값은 ATAK 의 망 안 SA 그룹 `239.2.3.1:6969` (UDP) 입니다.
- 게이트웨이 PC 와 ATAK 단말이 **멀티캐스트가 통하는 같은 망**에 있어야 합니다. 이 PC 방화벽에서 UDP 6969 수신을 허용하세요.
- 보내는 것: 팀원 위치(아군), 공유 범위 '전체' 인 접촉 보고·마커, (선택) ATHENA 표적. 받는 것: ATAK 단말 위치와 그 단말이 찍은 표적 — 지도에 출처 'ATAK 단말' 로 보이며 저장하지 않습니다.
- **CoT 는 암호화되지 않습니다.** 무전기 등 망 자체 암호화가 있는 곳에서만 켜세요.
- ATAK 지도에 안 보이면 단말의 TAK 프로토콜을 버전 0(XML)으로 고정하세요.

### 단말 분실 시
```bash
python -m gateway.admin revoke --username k2    # 발급된 토큰 모두 무효, 접속 중이면 30초 안에 끊김
python -m gateway.admin disable --username k2   # 계정 정지
```

## 운영·복구

### 관리자 계정 복구 (비밀번호 재설정 · 토큰 폐기)
`admin` 비밀번호를 잊었거나 관리자 계정을 다시 잡아야 하면 서버의 게이트웨이 폴더에서 아래 명령을 실행합니다 (새 비밀번호는 두 번 입력, 8자 이상).
```bash
cd /var/www/html/atak/gateway
.venv/bin/python -m gateway.admin passwd --username admin   # 비밀번호 재설정 · 기존 토큰 모두 무효
.venv/bin/python -m gateway.admin revoke --username admin   # 토큰만 폐기 (비밀번호는 그대로)
```
- DB에 바로 쓰이고 게이트웨이가 요청마다 토큰 버전을 DB에서 확인하므로 **재기동 없이 즉시** 반영됩니다. 바꾸기 전에 발급된 토큰은 모두 무효가 되고, 접속 중인 단말은 30초 안에 끊깁니다.
- `passwd` 는 비밀번호를 바꾸면서 기존 토큰도 함께 무효로 하고, `revoke` 는 비밀번호는 그대로 둔 채 발급된 토큰만 폐기합니다. 계정을 막으려면 `disable`, 풀려면 `enable` (`--username` 은 동일), 계정·제대 목록은 `python -m gateway.admin list` 로 봅니다.

### DDNS 도메인 포함 인증서 SAN 재발급
게이트웨이 IP 외에 DDNS 도메인(예: `your.ddns.domain`)으로도 접속하려면 그 이름을 인증서 SAN 에 넣어 다시 발급합니다. 기존 CA(`ca.pem`·`ca-key.pem`)는 그대로 두므로 이미 설치된 앱의 신뢰는 유지됩니다.
```bash
cd /var/www/html/atak
MOBILE_TLS_HOSTNAMES=your.ddns.domain sh gateway/tools/issue_cert.sh gateway/data/certs
./stop.sh && MOBILE_TLS_CERT=/var/www/html/atak/gateway/data/certs/cert.pem MOBILE_TLS_KEY=/var/www/html/atak/gateway/data/certs/key.pem sh ./start.sh
```
- `MOBILE_TLS_HOSTNAMES` 는 쉼표로 여러 개를 넣을 수 있고(`your.ddns.domain,atak.example.com`), `localhost`·`127.0.0.1` 과 `hostname -I` 의 현재 IP 는 자동으로 함께 들어갑니다. 필요한 이름이 이미 SAN 에 있고 30일 안에 만료되지 않으면 기존 인증서를 유지합니다.
- `openssl x509 -in gateway/data/certs/cert.pem -noout -ext subjectAltName` 으로 DNS 이름이 들어갔는지 확인한 뒤, 단말에서 `https://your.ddns.domain:5101/` 로 접속합니다. APK 는 접속 호스트가 인증서 SAN 에 있어야 통과합니다.

## Android 앱 (APK)
- 빌드: `ATHENA_KEYSTORE_PASS=<서명키 비밀번호> ./build_apk.sh` → `app/dist/athena-mobile.apk` (폰에서 `https://<게이트웨이>:5101/athena-mobile.apk` 로 받음)
  - 먼저 `./start.sh` 를 한 번 실행해 게이트웨이 전용 CA(`gateway/data/certs/ca.pem`)를 만들어야 한다. APK 에는 이 CA 만 들어간다.
  - `GATEWAY_URL=https://…:5101` 을 주면 앱 첫 실행 때 주소 칸의 기본값이 된다 (선택).
  - 서명 키(`~/.athena/athena-release.jks`)와 비밀번호는 따로 백업한다. 잃어버리면 설치된 앱을 업데이트할 수 없다.
- 게이트웨이 주소: 앱을 처음 켤 때 입력한다. 접속이 안 되면 [다시 시도] / [주소 변경] 창이 뜨고, **설정 → 화면·통신 → 게이트웨이 주소** 에서도 바꿀 수 있다. 주소를 바꾸면 다시 로그인한다.
- 게이트웨이 IP 가 바뀌면 `./start.sh` 로 다시 켜기만 하면 된다 (켤 때마다 지금 IP 로 인증서를 새로 발급). APK 는 다시 빌드하지 않는다.
- APK 는 기본으로 WebView 접속 호스트가 인증서 SAN(IP·DNS)에 있고 저장된 게이트웨이 호스트와 같은지 검증한다. DDNS·도메인으로도 접속하려면 게이트웨이를 받을 때 `MOBILE_TLS_HOSTNAMES=atak.example.com ./start.sh` 처럼 DNS 이름을 넣어 인증서를 다시 발급하세요.
- 꼭 필요한 경우에만 `GATEWAY_ALLOW_ANY_HOST=1 ./build_apk.sh` 로 호스트 이름 검증을 끌 수 있다 (권장하지 않음 — CA 키가 새면 어떤 주소의 위조 게이트웨이도 구별할 수 없다).
- 주의
  - 앱은 게이트웨이 PC 자신의 IP 로 접속해야 한다. 공유기 포트포워딩·공인 IP 처럼 인증서에 없는 주소로 접속하면 화면이 차단되고, 화면이 꺼진 동안의 위치 보고도 실패한다.
  - CA 개인키(`gateway/data/certs/ca-key.pem`)가 새면 앱의 HTTPS 를 가로챌 수 있다. 게이트웨이 PC 의 권한 관리를 철저히 한다.
  - PC 브라우저의 인증서 경고를 없애려면 `ca.pem` 을 브라우저(또는 OS)의 신뢰할 수 있는 루트 인증서로 설치한다.

## 조작
- **지도 길게 누르기**(마우스는 오른쪽 클릭): 원형 메뉴 — 마커 · 접촉 보고 · 요청 · 유도 · 측정 · 구역 · 선 · 좌표 공유. 손을 떼지 않고 방향으로 밀었다 떼면 바로 실행.
- **표적·팀원 누르기**: 그 대상의 원형 메뉴 (추적 고정, 유도선, 정찰·화력 요청, 관측 보고, 교신 공유 …).
- **오른쪽 아래 ✚**: 빠른 실행 원형 메뉴. **왼쪽 아래 SOS**: 2초 길게 눌러 비상 발신.
- 상태 막대: 위치 공유 켜기·끄기, 보낼 함, 통신 프로파일, 주간·야간(적색) 화면.

## 테스트
```bash
cd gateway && python -m pytest
cd app && npm run build      # 타입 검사 포함
```
