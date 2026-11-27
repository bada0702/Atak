# ATAK CoT 연동 설계 (2026-11-28)

## 1. 목적
현장 ATAK 단말과 아테나 모바일이 **같은 상황도**를 보게 한다.
지금은 ATAK 단말을 쓰는 인원과 아테나 모바일을 쓰는 인원이 서로의 위치·표적을 볼 수 없다.
게이트웨이가 ATAK 의 기본 통신 방식(CoT, 망 안 멀티캐스트)으로 위치·표적을 양방향으로 주고받는다.

## 2. 목표 · 비목표 · 실패 조건
- **목표**
  - 보내기: 팀원 위치, 접촉 보고·마커(공유 범위 '전체'만), (설정 시) ATHENA 표적 → ATAK 지도에 피아 부호로 표시.
  - 받기: ATAK 단말의 위치(SA)와 그 단말이 찍은 표적·지점 → 아테나 모바일 지도에 'ATAK' 출처의 읽기 전용 표적으로 표시.
  - 지우기·범위 축소('내 계통만'으로 변경)도 ATAK 에 반영.
- **비목표 (이번에 안 함)**
  - TAK 서버 역할(TCP/TLS 접속), 기존 TAK 서버 접속 — 필요해지면 송수신 계층만 바꿔 붙인다 (방식 B·C).
  - 선·구역·교신(GeoChat)·임무·요청·비상(911) 변환, 사진·파일(data package), DTED 내보내기.
  - ATAK 에서 받은 것을 우리 DB 에 저장하거나 우리 쪽에서 고치기.
  - TAK protocol v1(protobuf) — XML(v0)만 쓴다.
- **실패 조건**
  - '내 계통만' 객체가 ATAK 으로 나감.
  - 우리가 보낸 것이 되돌아와 지도에 두 번 그려지거나, 되먹임으로 끝없이 재전송됨.
  - 조작된·거대한 XML 한 통으로 게이트웨이가 멈추거나 느려짐.
  - 기능을 꺼 둔 상태에서 소켓을 열거나 패킷을 보냄.

## 3. 제약
- 게이트웨이 실행 코드는 표준 라이브러리만 (`xml.etree`, `asyncio` UDP). `defusedxml` 등 추가 의존 없음.
- 게이트웨이와 ATAK 단말이 **멀티캐스트가 통하는 같은 망**에 있어야 한다. 암호화는 망(무전기) 자체에 맡긴다 — CoT 는 평문.
- 기본은 꺼짐. 관리자만 켠다 (기존 `/api/multicast` 와 같은 권한).
- 실제 ATAK 단말은 개발 서버에 없다 → 실기 시험은 사용자 몫 (미검증으로 보고).

## 4. 방식 (검토한 것)
| 방식 | 내용 | 장단점 |
|---|---|---|
| **A. 망 안 멀티캐스트 (선택)** | ATAK 기본 SA 그룹 239.2.3.1:6969 에 CoT XML 송수신 | 단말 설정 없음, 기존 `multicast.py` 구조 재사용. 같은 망 필요, 평문 |
| B. 게이트웨이를 TAK 서버처럼 | ATAK 이 TCP/TLS(8087/8089)로 접속 | 라우팅 망·LTE 가능, TLS·단말 인증. 인증서 배포 필요, 구현량 2~3배 |
| C. 기존 TAK 서버에 접속 | 게이트웨이가 클라이언트 | TAK 서버가 있어야 함 |

사용자가 A 를 골랐다 (2026-11-28). 받은 것은 **읽기 전용 층**으로 둔다 (공유 객체로 저장하는 안은 작성자·권한·재동기화가 애매해 기각).

## 5. 설계

### 5-1. 모듈 구성 (`gateway/gateway/cot.py`, 새 파일)
- **변환 함수 (순수 함수, 단위 시험 대상)**
  - `position_event(pos) -> bytes` · `object_event(obj) -> bytes | None` · `target_event(target) -> bytes | None` · `delete_event(uid) -> bytes`
  - `parse_event(data: bytes) -> dict | None` — CoT XML → 표적 dict (`slim()` 이 받는 형식) 또는 삭제 지시. 이상하면 None.
- **`Cot` 클래스** — `Multicast` 와 같은 생애주기: `start()` / `stop()` / `configure(body)` / `status()` /
  `position_changed(pos)` / `object_changed(obj)`, 주기 재전송 루프, 수신 처리. 설정은 `data/cot.json`.
- `app.py`: `positions.on_update` 와 객체 변경 알림이 지금은 `mcast` 하나만 부른다 → 둘 다 부르게 묶는다.
  `GET/PUT /api/cot` (관리자). 시작·종료 때 `cot.start()/stop()`.

### 5-2. 설정 (`data/cot.json`)
`{'enabled': False, 'group': '239.2.3.1', 'port': 6969, 'iface': '', 'ttl': 1, 'send_positions': True, 'send_contacts': True, 'send_athena': False, 'receive': True}`
검사는 `multicast.validate()` 와 같은 규칙 (멀티캐스트 주소, 포트 범위, 인터페이스 주소).

### 5-3. 보내기 (아테나 → ATAK)
| 대상 | CoT type | uid | stale |
|---|---|---|---|
| 팀원 위치 | `a-f-<차원>-…` (아래 부호 표) | `athena-<게이트웨이id>-pos-<user_id>` | 2분 |
| 접촉 보고 | `a-<피아>-<차원>-…` | `athena-<게이트웨이id>-<obj_id>` | 10분 |
| 마커 | `a-u-G` (피아 없음 → 미상 지상 지점) | 같음 | 10분 |
| ATHENA 표적 (설정) | `a-<피아>-<차원>` | `athena-<게이트웨이id>-t-<target_id>` | 2분 |

- 공통: `how="m-g"`(위치)·`h-g-i-g-o`(사람 입력), `<point lat lon hae="9999999" ce le="9999999">`(고도·오차 모름 관례값, 위치는 accuracy 를 ce 로),
  `<detail><contact callsign="…"/><track course speed/></detail>`. 팀원 위치는 `<__group name="Cyan" role="Team Member"/>` 추가.
  callsign 은 호출부호 → 표시 이름 → 마커 종류 이름 순. 텍스트는 XML 이스케이프.
- 피아: friendly→f, hostile→h, neutral→n, 그 밖→u.
- 차원(부호 표): 기존 `TYPE_BY_SYMBOL` 을 재사용 — aircraft→`A`, ship→`S`, submarine→`U`, space→`P`, 그 밖→`G`. 지상 부대 부호면 `G-U-C`.
- 공유 범위 '전체'인 것만. 지우거나 '내 계통만'으로 바꾸면 `t-x-d-d` 삭제 이벤트(`<link uid=… relation="none" type="…"/>`)를 보낸다.
- UDP 는 유실되므로 살아 있는 것은 30초마다, 최근 24시간 안에 지운 것의 삭제는 같은 주기로 다시 보낸다 (`multicast.py` 의 `removed()` 재사용).
  한 번에 몰아 보내지 않고 기존처럼 간격(50ms)을 둔다.

### 5-4. 받기 (ATAK → 아테나)
- 받은 XML 은 **먼저 거른다**: 크기 64KB 초과, `<!DOCTYPE` 또는 `<!ENTITY` 포함, `<event>` 가 뿌리가 아님 → 버린다 (엔티티 폭탄 방지).
- 우리 uid(`athena-<게이트웨이id>-`)로 시작하면 버린다 (되먹임 방지). 다른 아테나 게이트웨이의 `athena-…` 는 받는다.
- type 이 `a-` 로 시작하는 것: 표적으로 `upstream.book.peer_upsert(target, now, ttl)`.
  - id `atak-<uid>`, 이름 = `contact@callsign` (없으면 uid 끝 8자), 피아 = type 두 번째 글자(f/a→friendly, h/s/j/k→hostile, n→neutral, 그 밖→unidentified),
    종류 = 세 번째 글자(A→aircraft, S→ship, U→submarine, P→space, 그 밖→land), `source: 'atak'`, course/speed(m/s→노트) 반영.
  - ttl = `stale - 지금` (최소 30초, 최대 1시간). 그 뒤 소식이 없으면 내린다.
  - **ATAK 단말의 위치(SA)는 팀원 목록이 아니라 지도의 아군 표적으로 보인다** (구현자 판단 아님 — 설계 결정: 우리 팀원 계층은 계정 기반이라 섞지 않는다).
- type `t-x-d-d`: link uid 의 `atak-<uid>` 표적을 내린다.
- `b-m-p-*`(지점 표시)는 미상 지상 지점으로 받는다. 그 밖(`t-x-c-t` 핑, `b-t-f` 채팅 등)은 버린다.
- 받은 ATAK 표적 수 상한 1,000 (넘으면 새 uid 는 버리고 status 에 경고).

### 5-5. 화면
- 관리자 설정(`app/src/screens/Settings.tsx`, 멀티캐스트 칸 옆)에 'ATAK 연동' 칸: 켜기, 그룹·포트·인터페이스, 보낼 것 선택, 상태(받은 ATAK 단말 수·표적 수·마지막 수신·오류).
- 표적 상세에 출처 'ATAK' 표시. 지도 표시는 기존 표적 표시를 그대로 쓴다.

## 6. 성공 기준 (확인 방법)
1. 변환: 팀원 위치·접촉 보고·마커·삭제가 기대한 CoT XML(type, uid, point, callsign, stale)이 됨 (pytest).
2. 파싱: ATAK 이 보내는 형태의 SA·적 표적·삭제 XML 이 기대한 표적 dict 가 됨. DOCTYPE/ENTITY·64KB 초과·깨진 XML 은 None (pytest).
3. '내 계통만' 객체는 보내지 않고, 범위를 바꾸면 삭제 이벤트가 나감 (pytest).
4. 루프백 멀티캐스트로 송수신: 내가 보낸 것은 표적 목록에 안 들어가고, 다른 uid 는 들어가고, stale 뒤 내려감 (pytest, `test_multicast.py` 방식).
5. 꺼진 상태에서는 소켓을 열지 않음 (pytest).
6. `/api/cot` 는 관리자만 (pytest). `npm run build` 통과.
7. 실제 ATAK 단말(같은 망)과 서로 위치·표적이 보임 — **사용자 실기 시험, 개발 서버에서는 미검증**.

## 7. 구현자 판단에 맡긴 것
- 게이트웨이 id 를 만드는 방법 (`multicast.py` 의 origin 재사용 권장), 재전송 간격의 세부.
- `Multicast` 와 공통 부분(소켓 열기·간격 송신)을 함수로 뽑을지 — 뽑더라도 기존 멀티캐스트 시험이 그대로 통과해야 한다.
- 관리자 설정 칸의 배치와 문구.

## 8. 확인 필요 (위험)
- 최신 ATAK 은 망 안 단말이 모두 지원하면 protobuf(v1)로 올려 쓴다. 우리는 v1 지원을 알리지 않으므로 XML 로 남을 것으로 보지만 **실기에서 확인 필요**.
  안 되면 단말의 '네트워크 → TAK 프로토콜'을 v0 으로 고정하라고 안내한다.
- ATAK 의 기본 SA 그룹·포트를 바꿔 쓰는 부대는 설정에서 맞춘다.
