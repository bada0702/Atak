# 국가 건물 자료 3D 건물 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** OpenStreetMap 에 건물이 없는 지역에서도 3D 건물이 보이도록, 국가 건물 자료(국토교통부 GIS건물통합정보)로 만든 건물 타일을 단말 3D 화면에 쓴다.

**Architecture:** 준비 도구 `build_buildings.py` 가 시도별 SHP 를 읽어 높이(`h`, m)만 남긴 단계 14 벡터 타일 `buildings.mbtiles` 를 만든다(인터넷 PC 또는 원본 보관 PC 에서 1회). 게이트웨이는 표준 라이브러리 `sqlite3` 로 이 파일을 읽어 `/tiles/bld/{z}/{x}/{y}` 로 주고, 로그인 응답에 `buildings: true/false` 를 실어 보낸다. 단말은 `buildings` 가 참이면 3D 에서 OSM 건물 대신 국가 건물 층을 켠다. 오프라인 받기에도 건물 타일을 넣는다.

**Tech Stack:** 준비 도구 — Python 3.12, `pyshp`·`pyproj`·`mapbox-vector-tile`(+`shapely`) (이 도구에서만 씀). 게이트웨이 — FastAPI, 표준 라이브러리만. 단말 — React 19 + MapLibre GL 6, `node --test`.

**Spec:** 별도 설계 문서 없음. 근거는 2026-11-29 대화 결론: 캐시된 단계 14 타일 419장 중 153장 건물 0개·205장 10개 미만, OSM 건물은 모두 `render_height` 있음 → 원인은 자료 공백. 국가 건물 자료로 보강하기로 함(2번 안).

## Global Constraints

- 게이트웨이(`gateway/gateway/`)는 새 외부 의존성을 들이지 않는다 (표준 라이브러리 `sqlite3`, `gzip` 만).
- 준비 도구 의존성은 `gateway/tools/requirements-buildings.txt` 에만 둔다 (`requirements-dem.txt` 와 같은 방식).
- 원본 자료는 저장소에 넣지 않는다. 테스트는 가상 좌표·가상 건물로만 만든다 (실제 지역·시설 좌표 금지).
- 건물 타일: 단계 **14 만**, 층 이름 `building`, 속성 `h`(정수 m) 하나. 범위 `[124, 33, 132, 39]`(서, 남, 동, 북 — 위성 범위와 같음).
- 높이 규칙: 원본 높이(m) > 0 이면 그것 → 아니면 지상층수 × **3.0m** → 둘 다 없으면 **6m**(OSM 기본과 같게). 결과를 3 ~ 600m 로 자른다.
- 건물은 **중심점이 든 타일 하나에만** 넣고 타일 경계에서 자르지 않는다 (건물이 작아 경계 넘침이 무시할 만함, 자르기 코드 생략).
- 파일 위치: 환경변수 `MOBILE_BUILDINGS_FILE`, 기본 `<MOBILE_DEM_DIR>/buildings.mbtiles`.
- 커밋 메시지 한국어, `기능:`/`설정:`/`문서:` 형식. 커밋 작성자는 `git -c user.name=athena -c user.email=noreply@local`.

## 결정 사항과 트레이드오프

- **국가 자료가 있으면 3D 에서 OSM 건물을 아예 끈다.** 같은 건물이 두 번 세워져 깜박이는 것을 막기 위해서다. 대신 국외(중국·일본 지역)는 3D 건물이 없어진다. 작전 지역이 국내라 받아들인다.
- **단계 13 에서는 국가 건물이 안 보인다** (타일이 단계 14 뿐). 단계 13 타일은 도심에서 수 MB 가 되어 뺐다. 단계 13 에서는 3D 건물 대신 평면 건물만 보인다.
- **원본은 로그인 후 직접 받아야 한다** (자동 다운로드 없음). 인터넷이 필요하므로 폐쇄망 반입 전에 받는다.
- 자료 판 번호(`?v=`)는 넣지 않는다. 자료를 다시 만들면 단말 캐시를 지워야 한다 (README 에 적는다).

## Review Focus

1. **원본 필드·좌표계가 계획과 다름** — 필드 이름이나 좌표계가 다르면 도구가 조용히 모두 6m 로 만들면 안 된다. 높이 필드를 하나도 못 찾으면 멈추고 알려야 한다. → Task 2 `test_missing_height_fields_raises`.
2. **건물 자료 파일이 없는 게이트웨이** — 지금처럼 OSM 3D 가 그대로 나와야 하고, `/tiles/bld` 는 오류 대신 204 를 줘야 한다. → Task 3 `test_bld_tile_without_file_is_204`, Task 4 `buildingVisibility(true, false)`.
3. **단계 14 가 아닌 요청·범위 밖 좌표** — 404, 서버 오류 없음. → Task 3 `test_bld_tile_bad_zoom_404`.
4. **gzip 으로 저장된 타일** — 도구가 gzip 으로 써도 단말은 압축이 풀린 pbf 를 받아야 한다(기존 `_plain_tile` 과 같게). → Task 3 `test_bld_tile_serves_plain_pbf`.
5. **오프라인 받기에서 확대 13 이하로 고른 경우** — 건물 타일을 0장 세야 한다(용량 예상이 틀리지 않게). → Task 5 `rangesFor bld under z14`.

## 파일 구조

| 파일 | 역할 |
|---|---|
| `gateway/tools/build_buildings.py` (새) | SHP → `buildings.mbtiles` 준비 도구 |
| `gateway/tools/requirements-buildings.txt` (새) | 도구 전용 의존성 |
| `gateway/tests/test_build_buildings.py` (새) | 높이 규칙·타일 번호·인코딩 시험 |
| `gateway/gateway/buildings.py` (새) | `buildings.mbtiles` 읽기 |
| `gateway/gateway/config.py` | `buildings_file` 설정 |
| `gateway/gateway/app.py` | `/tiles/bld` 경로, `session_info` 에 `buildings` |
| `gateway/tests/test_buildings.py` (새) | 읽기·경로 시험 |
| `app/src/map/buildings.ts` (새) | 건물 층 켜고 끄기 규칙 (외부 import 없음) |
| `app/tests/buildings.test.ts` (새) | 위 규칙 시험 |
| `app/src/map/style.ts` | `bld` 소스, `building-kr-3d` 층 |
| `app/src/map/MapView.tsx` | 3D 켤 때 층 선택 (`:827` 부근) |
| `app/src/types.ts` | `SessionInfo.buildings?: boolean` |
| `app/src/core/offlineMap.ts`, `app/src/ui/OfflineMaps.tsx` | 오프라인 받기에 `bld` |
| `README.md` | 자료 준비 방법, 환경변수 |

---

### Task 1: 원본 자료 확인 (멈춤 지점, 코드 없음)

GIS건물통합정보의 정확한 필드·좌표계는 **확인 필요**다. 아래가 맞는지 실제 시도 파일 하나로 확인한 뒤 Task 2 상수를 정한다.

- [ ] **Step 1:** 사용자가 국가공간정보포털(또는 브이월드) 오픈마켓에서 GIS건물통합정보 시도 SHP 하나를 받아 둔다 (로그인 필요, 인터넷 PC).
- [ ] **Step 2:** `.prj` 와 `.dbf` 필드 목록 확인: `python -c "import shapefile; r=shapefile.Reader('<파일>'); print([f[0] for f in r.fields]); print(r.record(0))"` 와 `.prj` 내용.
  예상: 좌표계 EPSG:5186(GRS80 중부원점) 계열, 지상층수 필드 `GRND_FLR`, 높이 필드 `HEIGHT`. 인코딩 `cp949`.
- [ ] **Step 3:** 다르면 Task 2 의 `HEIGHT_FIELDS`·`FLOOR_FIELDS`·`--src-crs` 기본값을 실제 값으로 고친다. 높이·층수 필드가 둘 다 없으면 **구현하지 말고 멈추고 보고**한다.

### Task 2: 준비 도구 `build_buildings.py`

**Files:**
- Create: `gateway/tools/build_buildings.py`, `gateway/tools/requirements-buildings.txt` (`pyshp>=2.3`, `pyproj>=3.6`, `mapbox-vector-tile>=2.0`, `shapely>=2.0`)
- Test: `gateway/tests/test_build_buildings.py`

**Interfaces:**
- Produces:
  - `HEIGHT_FIELDS = ('HEIGHT',)`, `FLOOR_FIELDS = ('GRND_FLR',)`, `ZOOM = 14`, `BOUNDS = (124.0, 33.0, 132.0, 39.0)`
  - `building_height(rec: dict) -> int` — 높이 규칙(Global Constraints).
  - `find_fields(field_names: list[str]) -> tuple[str | None, str | None]` — (높이 필드, 층수 필드). 둘 다 None 이면 `ValueError('높이·층수 필드가 없습니다: ...')`.
  - `tile_of(lon: float, lat: float, z: int = ZOOM) -> tuple[int, int]` — XYZ 타일 번호.
  - `encode_tile(z: int, x: int, y: int, features: list[tuple[list[list[tuple[float, float]]], int]]) -> bytes` — (경도·위도 고리 목록, h) 들을 `building` 층 MVT 로. gzip 으로 감싼다.
  - 명령: `python gateway/tools/build_buildings.py --src <SHP 폴더> --out <buildings.mbtiles> [--src-crs EPSG:5186] [--encoding cp949]`
  - 결과 mbtiles: 표준 `metadata`(name, format=pbf, minzoom=14, maxzoom=14, bounds, `json` 에 `vector_layers` = `[{"id":"building","fields":{"h":"Number"}}]`), `tiles`(TMS y).

- [ ] **Step 1: 실패하는 시험 작성**

```python
from tools.build_buildings import building_height, find_fields, tile_of, encode_tile

def test_height_prefers_measured():
    assert building_height({'HEIGHT': 45.2, 'GRND_FLR': 3}) == 45

def test_height_from_floors():
    assert building_height({'HEIGHT': 0, 'GRND_FLR': 10}) == 30

def test_height_default_and_clamp():
    assert building_height({}) == 6
    assert building_height({'GRND_FLR': 0}) == 6
    assert building_height({'HEIGHT': 1.0}) == 3
    assert building_height({'HEIGHT': 900}) == 600

def test_missing_height_fields_raises():
    with pytest.raises(ValueError):
        find_fields(['BD_MGT_SN', 'A1'])

def test_tile_of():
    assert tile_of(0.0, 0.0, 1) == (1, 1)
    assert tile_of(127.0, 37.5) == (13971, 6348)

def test_encode_roundtrip():
    mvt = pytest.importorskip('mapbox_vector_tile')
    ring = [(127.0, 37.5), (127.0001, 37.5), (127.0001, 37.5001), (127.0, 37.5)]
    data = encode_tile(14, 13971, 6348, [([ring], 30)])
    layer = mvt.decode(gzip.decompress(data))['building']
    assert [f['properties']['h'] for f in layer['features']] == [30]
```

- [ ] **Step 2:** `cd gateway && python -m pytest tests/test_build_buildings.py -v` → FAIL (모듈 없음).
- [ ] **Step 3: 구현** — 파일 상단 한국어 docstring(목적·사용법·권한·인터넷 필요 여부, `build_dem.py` 형식). 처리 순서:
  1. 폴더의 `*.shp` 를 하나씩 읽고(`pyshp`, `--encoding`), `pyproj.Transformer(src_crs, 'EPSG:4326', always_xy=True)` 로 변환.
  2. 건물마다 `tile_of(중심점)` → 임시 sqlite 표 `stage(z, x, y, h, geom BLOB)` 에 넣는다 (시도 경계에 걸친 타일을 합치려고, 메모리 대신 디스크). `geom` 은 경도·위도 고리를 `array('d')` 로 묶은 바이트.
  3. `SELECT ... ORDER BY x, y` 로 타일별 묶어 `encode_tile` → `tiles` 표. `mapbox_vector_tile.encode(..., default_options={'quantize_bounds': 타일 경위도 범위, 'extents': 4096, 'y_coord_down': False})`.
  4. 진행은 `logging` 으로 파일·건물 수, 끝에 타일 수·파일 크기.
- [ ] **Step 4:** 같은 시험 → PASS.
- [ ] **Step 5:** 커밋 `기능: 국가 건물 자료를 3D 건물 타일로 바꾸는 준비 도구`

### Task 3: 게이트웨이 건물 타일 제공

**Files:**
- Create: `gateway/gateway/buildings.py`, `gateway/tests/test_buildings.py`
- Modify: `gateway/gateway/config.py:59` 부근 (`buildings_file`), `gateway/gateway/app.py` (`session_info` `:423`, 새 경로는 `/tiles/dem` `:1161` 바로 뒤, `/tiles/{source}` 보다 **앞**에)

**Interfaces:**
- Consumes: Task 2 결과 파일 형식 (TMS y, gzip 가능).
- Produces:
  - `class BuildingTiles: __init__(self, path: Path)`, `available: bool`(파일 있음), `tile(z: int, x: int, y: int) -> bytes | None`(읽기 전용 sqlite, `check_same_thread=False`).
  - `Settings.buildings_file: Path` = `MOBILE_BUILDINGS_FILE` 또는 `dem_dir / 'buildings.mbtiles'`.
  - `GET /tiles/bld/{z}/{x}/{y}` (인증 필요): z ≠ 14 또는 x·y 범위 밖 → 404, 파일 없음·타일 없음 → 204, 있으면 `_plain_tile` 후 `application/x-protobuf`, `Cache-Control: private, max-age=2592000`.
  - `session_info()` 에 `'buildings': bld.available` 추가 (로그인·갱신 응답 모두).

- [ ] **Step 1: 실패하는 시험 작성** — 시험용 mbtiles 를 `tmp_path` 에 sqlite 로 직접 만든다(가상 바이트 `b'\x1a\x00'`). 기존 `test_app.py` 의 앱·로그인 픽스처 방식을 따른다.

```python
def test_reader_flips_y(tmp_path): ...       # tiles(14, 13971, 2**14-1-6348) 에 넣고 tile(14,13971,6348) == 넣은 바이트
def test_bld_tile_without_file_is_204(client_no_bld): assert get('/tiles/bld/14/13971/6348').status_code == 204
def test_bld_tile_bad_zoom_404(client): assert get('/tiles/bld/13/1/1').status_code == 404; assert get('/tiles/bld/14/99999/1').status_code == 404
def test_bld_tile_serves_plain_pbf(client): # gzip 으로 넣은 타일 → 응답 본문이 압축 푼 바이트, content-type application/x-protobuf
def test_login_reports_buildings(client, client_no_bld): # 로그인 응답 'buildings' 가 True / False
```

- [ ] **Step 2:** `cd gateway && python -m pytest tests/test_buildings.py -v` → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** `python -m pytest -q` 전체 → PASS.
- [ ] **Step 5:** 커밋 `기능: 게이트웨이에서 국가 건물 타일 제공`

### Task 4: 단말 3D 건물 층

**Files:**
- Create: `app/src/map/buildings.ts`, `app/tests/buildings.test.ts`
- Modify: `app/src/types.ts:40` (`SessionInfo` 에 `buildings?: boolean`), `app/src/map/style.ts` (소스·층), `app/src/map/MapView.tsx:827` (3D 켤 때), App → MapView 로 `buildings` prop 전달

**Interfaces:**
- Consumes: Task 3 `session.buildings`, `/tiles/bld/{z}/{x}/{y}`.
- Produces:
  - `buildings.ts`: `BLD_BOUNDS: [number, number, number, number] = [124, 33, 132, 39]`, `BLD_ZOOM = 14`, `bldUrlTemplate(origin: string): string` (`${origin}/tiles/bld/{z}/{x}/{y}`), `buildingVisibility(view3d: boolean, national: boolean): { 'building-3d': 'visible' | 'none'; 'building-kr-3d': 'visible' | 'none' }`.
  - `style.ts`: 소스 `bld` (`vector`, minzoom 14, maxzoom 14, bounds `BLD_BOUNDS`, attribution `국토교통부 GIS건물통합정보`), 층 `building-kr-3d` (`fill-extrusion`, `'source-layer': 'building'`, minzoom 14, 숨김, 높이 `['get', 'h']`, 색·불투명도는 `building-3d` 와 같게). `LAYERS_3D` 에서 `building-3d` 는 빼고 `buildingVisibility` 로 따로 켠다.
  - `MapView` props: `buildings: boolean`.

- [ ] **Step 1: 실패하는 시험 작성** (`app/tests/buildings.test.ts`, `demTiles.test.ts` 형식)

```ts
assert.deepEqual(buildingVisibility(false, true), { 'building-3d': 'none', 'building-kr-3d': 'none' });
assert.deepEqual(buildingVisibility(true, true), { 'building-3d': 'none', 'building-kr-3d': 'visible' });
assert.deepEqual(buildingVisibility(true, false), { 'building-3d': 'visible', 'building-kr-3d': 'none' });
assert.equal(bldUrlTemplate('https://a'), 'https://a/tiles/bld/{z}/{x}/{y}');
```

- [ ] **Step 2:** `cd app && npm test` → FAIL.
- [ ] **Step 3:** 구현. `MapView` 의 3D 효과(`[ready, props.view3d]`)에서 `buildingVisibility(props.view3d, props.buildings)` 로 두 층 visibility 설정, 의존성에 `props.buildings` 추가.
- [ ] **Step 4:** `npm test` PASS, `npm run build` PASS.
- [ ] **Step 5:** 커밋 `기능: 국가 건물 자료가 있으면 3D 에서 국가 건물 층 사용`

### Task 5: 오프라인 받기에 건물 타일

**Files:**
- Modify: `app/src/core/offlineMap.ts` (`Layer`, `ranges`, `EST_BYTES`), `app/src/ui/OfflineMaps.tsx:46,133`

**Interfaces:**
- Consumes: Task 4 `BLD_BOUNDS`, `BLD_ZOOM`.
- Produces: `Layer = 'vector' | 'sat' | 'dem' | 'bld'`. `bld` 범위 = `intersect(bbox, BLD_BOUNDS)`, 단계 `[14, 14]` 이고 `maxZoom < 14` 면 빈 목록. 타일 주소 `${origin}/tiles/bld/{z}/{x}/{y}`. `EST_BYTES.bld = 40_000` (추정 — 실제 파일 만든 뒤 평균으로 고친다). `OfflineMaps` 는 `buildings` prop 이 참일 때 `layers` 에 `'bld'` 추가, 목록 표시에 `+건물`.

- [ ] **Step 1: 실패하는 시험 작성** — `ranges` 가 외부 import 가 있어 node 시험이 어려우면, 범위 계산을 `buildings.ts` 에 `bldRanges(bbox, maxZoom)` 로 두고 `app/tests/buildings.test.ts` 에 추가:

```ts
assert.deepEqual(bldRanges([127, 37.4, 127.1, 37.5], 13), []);          // rangesFor bld under z14
assert.equal(bldRanges([127, 37.4, 127.1, 37.5], 16).length, 1);        // 단계 14 하나만
assert.deepEqual(bldRanges([140, 37, 141, 38], 16), []);                // 범위 밖
```

- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3:** 구현 (`offlineMap.ts` 의 `ranges` 가 `bld` 일 때 `bldRanges` 사용).
- [ ] **Step 4:** `npm test`, `npm run build` PASS.
- [ ] **Step 5:** 커밋 `기능: 오프라인 지도 받기에 국가 건물 타일 포함`

### Task 6: 문서와 실제 자료 확인

**Files:**
- Modify: `README.md` (환경변수 표에 `MOBILE_BUILDINGS_FILE`, "3D 건물 자료 준비" 절 — 받는 곳·로그인 필요·인터넷 필요·명령·재생성 시 단말 캐시 지우기)

- [ ] **Step 1:** README 작성.
- [ ] **Step 2:** 원본이 있는 PC 에서 시도 하나로 도구 실행 → 타일 수·파일 크기 기록, `EST_BYTES.bld` 를 실제 평균으로 고친다.
- [ ] **Step 3: 화면 확인** — 지금 OSM 건물이 비어 있는 지역에서 3D 켜고 단계 14 이상: 건물이 세워지고 높이가 층수와 비슷한지, 깜박임(이중 건물)이 없는지. 건물 파일을 빼고 재시작하면 예전처럼 OSM 3D 가 나오는지. 이 서버에서 못 하면 "미검증" 으로 기록.
- [ ] **Step 4:** 커밋 `문서: 3D 건물 자료 준비 방법`

## 확인 필요 (구현 전·중)

- GIS건물통합정보 필드 이름·좌표계·인코딩 (Task 1).
- 전국 `buildings.mbtiles` 크기 — 추정 수백 MB ~ 1GB. 실제 값은 Task 6 에서.
- 도구 실행 시간 — 전국 수백만 동, Python 인코딩이라 수십 분 이상 걸릴 수 있음.
- 원본 자료 이용 조건(재배포·군 내부 사용) — 사용자 확인.
