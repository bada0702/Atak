"""국가 건물 자료(국토교통부 GIS건물통합정보)를 3D 건물 타일로 바꾼다 (준비 단계 도구).

목적: OpenStreetMap 에 건물이 없는 지역에서도 단말 3D 화면에 건물이 서도록, 건물 윤곽과 높이만 남긴
      단계 14 벡터 타일 파일(buildings.mbtiles)을 만든다. 게이트웨이(gateway/buildings.py)는 표준 라이브러리로 이 파일을 읽는다.

사용법:
  pip install -r gateway/tools/requirements-buildings.txt     # 이 도구에서만 쓴다
  python gateway/tools/build_buildings.py --src <시도별 SHP 폴더> --out <MOBILE_DEM_DIR>/buildings.mbtiles
         [--src-crs EPSG:5186] [--encoding cp949]

  원본: 국가공간정보포털·브이월드의 GIS건물통합정보 시도별 SHP. **로그인해서 직접 받아야 하고 인터넷이 필요하다** —
        폐쇄망 반입 전에 받는다. 이 도구 자체는 인터넷을 쓰지 않는다.
  높이: 원본 높이(m) > 0 → 그것, 아니면 지상층수 × 3m, 둘 다 없으면 6m. 3 ~ 600m 로 자른다.
  건물은 중심점이 든 타일 하나에만 넣고 경계에서 자르지 않는다 (건물이 작아 넘침이 무시할 만하다).

권한: 원본 폴더 읽기, 출력 파일 쓰기 권한만 필요하다.
"""
import argparse
import gzip
import json
import logging
import math
import os
import sqlite3
import sys
from pathlib import Path

log = logging.getLogger('build_buildings')

HEIGHT_FIELDS = ('HEIGHT',)
FLOOR_FIELDS = ('GRND_FLR',)
ZOOM = 14
BOUNDS = (124.0, 33.0, 132.0, 39.0)  # 서, 남, 동, 북 (단말 map/buildings.ts BLD_BOUNDS 와 같게)
FLOOR_M = 3.0
DEFAULT_M = 6
MIN_M, MAX_M = 3, 600
EXTENT = 4096
R = 6378137.0


def _num(v) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def building_height(rec: dict) -> int:
    """건물 높이(정수 m). 규칙은 파일 머리말 참고."""
    h = max((_num(rec.get(f)) for f in HEIGHT_FIELDS), default=0.0)
    if h <= 0:
        h = max((_num(rec.get(f)) for f in FLOOR_FIELDS), default=0.0) * FLOOR_M
    if h <= 0:
        h = DEFAULT_M
    return int(min(max(round(h), MIN_M), MAX_M))


def find_fields(field_names: list[str]) -> tuple[str | None, str | None]:
    """(높이 필드, 층수 필드). 둘 다 없으면 모두 6m 가 되어 버리므로 멈춘다."""
    hf = next((f for f in HEIGHT_FIELDS if f in field_names), None)
    ff = next((f for f in FLOOR_FIELDS if f in field_names), None)
    if hf is None and ff is None:
        raise ValueError(f'높이·층수 필드가 없습니다: {field_names} (HEIGHT_FIELDS/FLOOR_FIELDS 를 원본에 맞게 고치세요)')
    return hf, ff


def tile_of(lon: float, lat: float, z: int = ZOOM) -> tuple[int, int]:
    """XYZ 타일 번호."""
    n = 2 ** z
    r = math.radians(lat)
    x = int((lon + 180.0) / 360.0 * n)
    y = int((1.0 - math.log(math.tan(r) + 1.0 / math.cos(r)) / math.pi) / 2.0 * n)
    return min(max(x, 0), n - 1), min(max(y, 0), n - 1)


def _merc(lon: float, lat: float) -> tuple[float, float]:
    return R * math.radians(lon), R * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))


def _tile_bounds_m(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    """타일의 웹 메르카토르 범위 (minx, miny, maxx, maxy)."""
    size = 2 * math.pi * R / 2 ** z
    minx = -math.pi * R + x * size
    maxy = math.pi * R - y * size
    return minx, maxy - size, minx + size, maxy


def encode_tile(z: int, x: int, y: int, features: list[tuple[list[list[tuple[float, float]]], int]]) -> bytes:
    """(경도·위도 고리 목록 [바깥, 구멍...], h) 들을 'building' 층 MVT 로 만들어 gzip 으로 감싼다."""
    import mapbox_vector_tile
    from shapely.geometry import Polygon

    feats = []
    for rings, h in features:
        m = [[_merc(lon, lat) for lon, lat in ring] for ring in rings]
        try:
            poly = Polygon(m[0], m[1:])
        except ValueError:  # 점이 모자란 고리 — 그 건물만 버린다
            continue
        if not poly.is_valid:
            poly = poly.buffer(0)
        if poly.is_empty:
            continue
        feats.append({'geometry': poly, 'properties': {'h': h}})
    data = mapbox_vector_tile.encode(
        [{'name': 'building', 'features': feats}],
        default_options={'quantize_bounds': _tile_bounds_m(z, x, y), 'extents': EXTENT, 'y_coord_down': False})
    return gzip.compress(data)


def _polygons(shape) -> list[list[list[tuple[float, float]]]]:
    """도형의 폴리곤들. 빈 도형·점이 4개 미만인 바깥 고리는 버리고, 그런 구멍은 뺀다 (레코드 하나로 전체가 멈추지 않게)."""
    if shape.shapeType == 0 or not shape.points:  # NULL 도형
        return []
    geo = shape.__geo_interface__
    polys = [geo['coordinates']] if geo['type'] == 'Polygon' else list(geo['coordinates']) if geo['type'] == 'MultiPolygon' else []
    out = []
    for rings in polys:
        if rings and len(rings[0]) >= 4:
            out.append([rings[0]] + [r for r in rings[1:] if len(r) >= 4])
    return out


def stage_file(db: sqlite3.Connection, shp: Path, src_crs: str, encoding: str) -> int:
    """SHP 하나의 건물을 임시 표에 넣는다 (시도 경계에 걸친 타일을 합치려고 메모리 대신 디스크)."""
    import shapefile
    from pyproj import Transformer

    tr = Transformer.from_crs(src_crs, 'EPSG:4326', always_xy=True)
    n = skipped = fallback = records = 0
    with shapefile.Reader(str(shp), encoding=encoding) as r:
        names = [f[0] for f in r.fields[1:]]
        find_fields(names)
        rows = []
        for sr in r.iterShapeRecords():
            rec = sr.record.as_dict()
            h = building_height(rec)
            polys = _polygons(sr.shape)
            if not polys:
                skipped += 1
                continue
            records += 1
            if all(_num(rec.get(f)) <= 0 for f in HEIGHT_FIELDS + FLOOR_FIELDS):
                fallback += 1
            for rings in polys:
                ll = [[tuple(round(c, 7) for c in tr.transform(px, py)) for px, py in ring] for ring in rings]
                xs = [p[0] for p in ll[0]]
                ys = [p[1] for p in ll[0]]
                cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
                if not (BOUNDS[0] <= cx <= BOUNDS[2] and BOUNDS[1] <= cy <= BOUNDS[3]):
                    continue
                tx, ty = tile_of(cx, cy)
                rows.append((tx, ty, h, json.dumps(ll, separators=(',', ':'))))
                n += 1
            if len(rows) >= 50_000:
                db.executemany('INSERT INTO stage VALUES (?,?,?,?)', rows)
                rows.clear()
        db.executemany('INSERT INTO stage VALUES (?,?,?,?)', rows)
    db.commit()
    if skipped:
        log.info('%s: 도형이 비었거나 깨진 레코드 %d 개 건너뜀', shp.name, skipped)
    # 필드는 있는데 값이 비어 있으면 모두 6m 가 된다 — 필드 이름이 원본과 다를 때 알아차리게 한다
    if records and fallback / records > 0.5:
        log.warning('%s: 건물 %d 동 중 %d 동이 높이·층수 값이 없어 6m 로 세워집니다 (필드 이름 %s / %s 확인)',
                    shp.name, records, fallback, HEIGHT_FIELDS, FLOOR_FIELDS)
    return n


def write_mbtiles(stage: sqlite3.Connection, out: Path) -> int:
    """임시 표를 타일별로 묶어 mbtiles(TMS y)로 쓴다."""
    out.unlink(missing_ok=True)
    db = sqlite3.connect(out)
    db.executescript(
        'CREATE TABLE metadata (name TEXT, value TEXT);'
        'CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);'
        'CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row);')
    meta = {
        'name': 'buildings', 'format': 'pbf', 'minzoom': str(ZOOM), 'maxzoom': str(ZOOM),
        'bounds': ','.join(str(v) for v in BOUNDS), 'attribution': '국토교통부 GIS건물통합정보',
        'json': json.dumps({'vector_layers': [{'id': 'building', 'fields': {'h': 'Number'}}]}),
    }
    try:
        db.executemany('INSERT INTO metadata VALUES (?,?)', meta.items())
        count = 0
        cur_key, feats = None, []

        def flush():
            nonlocal count
            if cur_key and feats:
                x, y = cur_key
                db.execute('INSERT INTO tiles VALUES (?,?,?,?)', (ZOOM, x, 2 ** ZOOM - 1 - y, encode_tile(ZOOM, x, y, feats)))
                count += 1

        for x, y, h, geom in stage.execute('SELECT x, y, h, geom FROM stage ORDER BY x, y'):
            if (x, y) != cur_key:
                flush()
                cur_key, feats = (x, y), []
                if count and count % 1000 == 0:
                    log.info('타일 %d 장', count)
                    db.commit()
            feats.append((json.loads(geom), h))
        flush()
        db.commit()
    finally:
        db.close()
    return count


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description='GIS건물통합정보 SHP → 3D 건물 타일(buildings.mbtiles)')
    ap.add_argument('--src', type=Path, required=True, help='시도별 SHP 폴더')
    ap.add_argument('--out', type=Path, required=True, help='만들 buildings.mbtiles 경로')
    ap.add_argument('--src-crs', default='EPSG:5186', help='원본 좌표계 (.prj 확인)')
    ap.add_argument('--encoding', default='cp949', help='dbf 글자 인코딩')
    a = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(message)s')

    files = sorted(a.src.glob('**/*.shp'))
    if not files:
        log.error('SHP 파일이 없습니다: %s', a.src)
        return 1
    a.out.parent.mkdir(parents=True, exist_ok=True)
    stage_path = a.out.with_suffix('.stage.sqlite')
    # 운영 중인 파일은 다 만든 뒤에야 바꾼다 (실패하면 옛 파일이 그대로 남고, 반쯤 만든 파일이 보이지 않는다)
    tmp_out = a.out.with_name(a.out.name + '.tmp')
    stage_path.unlink(missing_ok=True)
    stage = sqlite3.connect(stage_path)
    stage.execute('CREATE TABLE stage (x INTEGER, y INTEGER, h INTEGER, geom TEXT)')
    try:
        for shp in files:
            log.info('%s: 건물 %d 동', shp.name, stage_file(stage, shp, a.src_crs, a.encoding))
        stage.execute('CREATE INDEX stage_xy ON stage (x, y)')
        n = write_mbtiles(stage, tmp_out)
        os.replace(tmp_out, a.out)
    finally:
        stage.close()
        stage_path.unlink(missing_ok=True)
        tmp_out.unlink(missing_ok=True)
    log.info('완료: 타일 %d 장, %.1f MB → %s', n, a.out.stat().st_size / 1e6, a.out)
    return 0


if __name__ == '__main__':
    sys.exit(main())
