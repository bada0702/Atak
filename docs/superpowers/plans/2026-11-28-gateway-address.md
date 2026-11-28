# Android 앱 게이트웨이 주소 변경 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 게이트웨이 IP 가 바뀌어도 APK 재설치 없이 앱에서 주소만 바꿔 접속한다.

**Architecture:** 게이트웨이가 전용 CA 로 켤 때마다 현재 IP 용 서버 인증서를 발급하고, APK 에는 CA 만 넣는다. 앱은 저장된 주소로 Capacitor 설정(`server.url`)을 실행 중에 만들고, 서버 인증서가 CA 서명이면 통과시킨다. 주소는 첫 실행·접속 실패·설정 화면에서 바꾼다.

**Tech Stack:** POSIX sh + openssl, Capacitor 8 Android (Java 21, JUnit 4.13), React 19, pytest.

**Spec:** `docs/superpowers/specs/2026-11-28-gateway-address-design.md`

## Global Constraints
- 게이트웨이는 Linux 만. 쉘은 POSIX sh (기존 `start.sh` 와 같은 스타일, bash 전용 문법 금지).
- CA: RSA 3072, 3650일, `CN=ATHENA Mobile CA`, `basicConstraints=critical,CA:TRUE`, `keyUsage=critical,keyCertSign,cRLSign`. 파일 `gateway/data/certs/ca.pem`, `ca-key.pem`(600).
- 서버 인증서: RSA 2048, 825일, `CN=ATHENA Mobile`, SAN = `DNS:localhost,IP:127.0.0.1` + `hostname -I` 의 IPv4 전부, `extendedKeyUsage=serverAuth`. 켤 때마다 다시 발급. 파일 `cert.pem`, `key.pem`(600).
- 인증서 우선순위: `MOBILE_TLS_CERT`/`MOBILE_TLS_KEY` 직접 지정 > CA 발급. ATHENA v4 인증서 자동 사용은 없앤다.
- 앱 주소 저장: `SharedPreferences("athena_gateway")` 키 `url`. 기본 포트 5101. `http://` 거부.
- APK 리소스: CA 는 `res/raw/gateway_ca.pem`, 기본 주소는 `res/values/gateway.xml` 의 `<string name="default_gateway_url">` (빌드 생성, git 제외).
- 주석·문서·커밋은 한국어, 커밋 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, push 하지 않음. `app/tsconfig.tsbuildinfo` 는 커밋하지 않는다.
- 시험: 게이트웨이 `cd gateway && .venv/bin/python -m pytest -q`, 앱 `cd app && npm run build && npm test`, Android `cd app/android && sh ./gradlew --no-daemon -q testDebugUnitTest assembleDebug`.

## Review Focus
1. 주소에 공백·대문자 스킴·끝 슬래시·경로·IPv6 가 섞여 들어옴 → 정리되거나 거부돼야 한다 (Task 3 시험).
2. 다른 키로 자체 서명한 인증서·만료된 CA 발급 인증서 → 앱이 거부해야 한다 (Task 3 시험).
3. `start.sh` 를 두 번 실행 → CA 는 그대로, 서버 인증서만 새로 (Task 1 시험).
4. 잘못된 주소로 첫 실행 → 빈 화면에 갇히지 않고 오류 창이 뜬다 (Task 4, 실기 확인 항목).
5. `hostname -I` 에 IPv6·도커 브리지 주소가 섞임 → IPv6 는 빼고 IPv4 는 모두 넣는다 (Task 1 시험).

---

### Task 1: CA·서버 인증서 발급 스크립트

**Files:**
- Create: `gateway/tools/issue_cert.sh`
- Modify: `start.sh` (4단계 인증서 블록 전체 교체)
- Test: `gateway/tests/test_issue_cert.py`

**Interfaces:**
- Produces: `sh gateway/tools/issue_cert.sh <cert_dir> [ip ...]` — `<cert_dir>` 에 `ca.pem`·`ca-key.pem`(없을 때만)·`cert.pem`·`key.pem` 을 만든다. IP 인자가 없으면 `hostname -I` 를 쓴다. 성공 0, 실패(openssl 없음 포함) 1 + stderr 한 줄.

- [ ] **Step 1: 실패하는 시험 작성** — `tmp_path` 에 스크립트를 IP `192.0.2.10 10.0.0.5 fe80::1` 로 실행:
  - `test_issues_ca_and_server_cert`: 반환 0, 네 파일 존재, `openssl verify -CAfile ca.pem cert.pem` 출력에 `OK`.
  - `test_san_has_ipv4_only`: `openssl x509 -ext subjectAltName` 출력에 `127.0.0.1`, `192.0.2.10`, `10.0.0.5`, `localhost` 있음, `fe80` 없음.
  - `test_keeps_ca_reissues_server`: 두 번째 실행(IP `192.0.2.20`) 뒤 `ca.pem` 바이트 같음, `cert.pem` 바뀜, SAN 에 `192.0.2.20` 있고 `192.0.2.10` 없음.
  - `test_key_permissions`: `ca-key.pem`, `key.pem` 의 `stat.S_IMODE == 0o600`.
- [ ] **Step 2: 실행해 실패 확인** — `.venv/bin/python -m pytest tests/test_issue_cert.py -q` → 스크립트 없음으로 FAIL.
- [ ] **Step 3: `issue_cert.sh` 구현** — 상단에 목적·사용법·권한 주석. 확장은 임시 설정 파일(`mktemp`) 로 넘긴다 (`-addext` 는 `openssl x509 -req` 에 없음). 서버 키·CSR 은 `openssl req -new`, 서명은 `openssl x509 -req -CA … -CAcreateserial` 대신 `-set_serial` 에 `$(date +%s)` 사용 (serial 파일을 남기지 않게).
- [ ] **Step 4: 통과 확인** — 같은 명령 PASS, 전체 pytest PASS.
- [ ] **Step 5: `start.sh` 교체** — 우선순위대로: 환경변수 지정이면 그대로; 아니면 `sh "$GW/tools/issue_cert.sh" "$GW/data/certs"` 성공 시 `MOBILE_TLS_*` 지정, 실패 시 `[경고] … HTTP 로 기동` (기존 문구 유지). v4 인증서 분기 삭제. 확인: `./stop.sh; ./start.sh` 후 `curl -sk -o /dev/null -w '%{http_code}' https://localhost:5101/` → `200`, `openssl verify` OK.
- [ ] **Step 6: 커밋** — `기능: 게이트웨이 전용 CA 와 켤 때마다 현재 IP 인증서 발급`

### Task 2: APK 빌드가 CA·기본 주소를 넣도록

**Files:**
- Modify: `build_apk.sh`, `app/android/app/.gitignore`, `app/capacitor.config.ts`

**Interfaces:**
- Produces: `res/raw/gateway_ca.pem`, `res/xml/network_security_config.xml`(base-config: system + `@raw/gateway_ca`), `res/values/gateway.xml`(`default_gateway_url`, `GATEWAY_URL` 없으면 빈 문자열). `capacitor.config.json` 에는 `server` 를 넣지 않는다 (앱이 실행 중에 정함).

- [ ] **Step 1: `build_apk.sh` 수정** — CA 없으면 `[오류] … 먼저 ./start.sh 를 한 번 실행하세요` 로 종료. SAN 검사·`hostname -I` 기본 주소 계산 삭제. `GATEWAY_URL` 는 XML 이스케이프해 `gateway.xml` 에만. 기존 `gateway_cert.pem` 이 있으면 지운다. 사용법 주석 갱신 (주소는 앱에서 입력, `GATEWAY_URL` 은 첫 화면 기본값).
- [ ] **Step 2: `capacitor.config.ts`** — `server` 항목과 `GATEWAY_URL` 읽기 삭제, 주석: 주소는 앱이 실행 중에 정한다(MainActivity).
- [ ] **Step 3: `.gitignore`** — `gateway_cert.pem` 줄을 `gateway_ca.pem`, `res/values/gateway.xml` 로 교체.
- [ ] **Step 4: 확인** — 서명 없이 리소스 생성 부분만 확인: `GATEWAY_URL=https://192.0.2.1:5101 sh -c '. 생성 부분'` 대신, 생성 블록을 실행한 뒤 `xmllint --noout` (없으면 `python3 -c 'import xml.dom.minidom,sys;xml.dom.minidom.parse(sys.argv[1])'`) 로 두 XML 이 올바른지, `git status` 에 생성 파일이 안 보이는지.
- [ ] **Step 5: 커밋** — `설정: APK 에 게이트웨이 CA 와 기본 주소만 넣도록 빌드 변경`

### Task 3: 주소 정리·CA 검증 (순수 Java)

**Files:**
- Create: `app/android/app/src/main/java/com/athena/mobile/GatewayUrl.java`, `CaCheck.java`
- Test: `app/android/app/src/test/java/com/athena/mobile/GatewayUrlTest.java`, `CaCheckTest.java`

**Interfaces:**
- Produces:
  - `static String GatewayUrl.normalize(String input)` — 정리된 `https://host:port` 또는 잘못이면 `null`.
  - `static boolean CaCheck.signedBy(X509Certificate leaf, X509Certificate ca, Date now)` — `leaf.verify(ca.getPublicKey())` 성공 && `leaf.checkValidity(now)` 성공이면 true, 예외는 false.

- [ ] **Step 1: 실패하는 시험 작성**
  - `normalize(" 192.168.0.9 ") == "https://192.168.0.9:5101"`, `"HTTPS://Gw.Local:8443/abc/"` → `"https://gw.local:8443"`, `"192.168.0.9:7000"` → `"https://192.168.0.9:7000"`, `"[fe80::1]"` → `"https://[fe80::1]:5101"`, `"http://1.2.3.4"` → `null`, `""`·`"   "`·`"https://"`·`"1.2.3.4:99999"`·`"a b"` → `null`.
  - `CaCheck`: 시험 자원(`src/test/resources/`)에 openssl 로 만든 `ca.pem`, `leaf.pem`(CA 서명), `other.pem`(다른 키 자체 서명) 을 둔다. `signedBy(leaf, ca, 지금) == true`, `signedBy(other, ca, 지금) == false`, `signedBy(leaf, ca, 2100-01-01) == false`.
- [ ] **Step 2: 실패 확인** — `sh ./gradlew --no-daemon -q testDebugUnitTest` → 클래스 없음으로 FAIL.
- [ ] **Step 3: 구현** — `normalize` 는 `java.net.URI` 로 파싱 (스킴 없으면 `https://` 붙여서), 호스트 소문자, 포트 1~65535.
- [ ] **Step 4: 통과 확인** — 같은 명령 PASS.
- [ ] **Step 5: 커밋** — `기능: 게이트웨이 주소 정리와 CA 서명 확인`

### Task 4: 앱 시작·주소 입력·오류 창·설정 플러그인

**Files:**
- Modify: `app/android/app/src/main/java/com/athena/mobile/MainActivity.java`
- Create: `app/android/app/src/main/java/com/athena/mobile/GatewayAddressPlugin.java`

**Interfaces:**
- Consumes: `GatewayUrl.normalize`, `CaCheck.signedBy` (Task 3), 리소스 `gateway_ca`·`default_gateway_url` (Task 2).
- Produces: Capacitor 플러그인 이름 `GatewayAddress` — `get() → { url: string }`, `change() → {}` (입력 창을 띄우고 저장되면 `MainActivity.restartWith(url)`).

- [ ] **Step 1: MainActivity** — `onCreate` 에서 `registerPlugin(GatewayAddressPlugin.class)`; 저장 주소가 있으면 `config = new CapConfig.Builder(this).setServerUrl(url).setUseLegacyBridge(true).create()` 후 `super.onCreate`, 없으면 `super.onCreate` 뒤 주소 입력 창(저장 시 `restartWith`). 입력 창: AlertDialog + EditText(기본값 `default_gateway_url`), 정리 실패면 "주소 형식이 올바르지 않습니다" 로 다시. `restartWith(url)`: 저장 후 `recreate()`.
  - WebViewClient: `onReceivedSslError` 는 `CaCheck.signedBy` 로 판정 (기존 인증서 바이트 비교 대체). 거부·`onReceivedError`(main frame) 이면 "게이트웨이(주소)에 연결할 수 없습니다" 창 — [다시 시도]=`reload`, [주소 변경]=입력 창. 같은 창이 겹쳐 뜨지 않게 하나만.
- [ ] **Step 2: 플러그인** — `@CapacitorPlugin(name = "GatewayAddress")`, `get`/`change` 구현.
- [ ] **Step 3: 확인** — `sh ./gradlew --no-daemon -q testDebugUnitTest assembleDebug` 성공. (실기 동작은 미검증 항목)
- [ ] **Step 4: 커밋** — `기능: 앱에서 게이트웨이 주소 입력·변경과 접속 실패 안내`

### Task 5: 설정 화면 '게이트웨이 주소' 칸과 문서

**Files:**
- Modify: `app/src/native.ts`, `app/src/screens/Settings.tsx`, `README.md`

**Interfaces:**
- Consumes: 플러그인 `GatewayAddress` (Task 4).
- Produces: `native.ts` 의 `gatewayAddress(): Promise<string | null>`, `changeGatewayAddress(): Promise<void>` (웹에서는 null / 아무것도 안 함).

- [ ] **Step 1: native.ts** — `registerPlugin('GatewayAddress')` 로 두 함수.
- [ ] **Step 2: Settings.tsx** — `isNative` 일 때만 보이는 칸: 현재 주소, [변경] 단추, 안내 "주소를 바꾸면 새 주소에서 다시 로그인합니다". 위치는 기존 설정 구조를 따라 정한다.
- [ ] **Step 3: README** — APK 설치 절: 첫 실행 때 주소 입력, 설정에서 변경, IP 가 바뀌면 `./start.sh` 재시작만, PC 브라우저 경고를 없애려면 `gateway/data/certs/ca.pem` 설치, CA 개인키 관리 주의, 포트포워딩·공인 IP 로 접속하면 백그라운드 위치 보고 실패.
- [ ] **Step 4: 확인** — `cd app && npm run build && npm test` PASS, 브라우저에서 설정 화면에 칸이 안 보임 (웹).
- [ ] **Step 5: 커밋** — `기능: 설정 화면에서 게이트웨이 주소 변경`
