import gzip

import pytest

from tools.build_buildings import building_height, encode_tile, find_fields, tile_of


def test_height_prefers_measured():
    assert building_height({'HEIGHT': 45.2, 'GRND_FLR': 3}) == 45


def test_height_from_floors():
    assert building_height({'HEIGHT': 0, 'GRND_FLR': 10}) == 30


def test_height_default_and_clamp():
    assert building_height({}) == 6
    assert building_height({'GRND_FLR': 0}) == 6
    assert building_height({'HEIGHT': 1.0}) == 3
    assert building_height({'HEIGHT': 900}) == 600


def test_height_ignores_bad_values():
    # 원본 dbf 에는 빈 칸·문자열이 섞여 있다
    assert building_height({'HEIGHT': None, 'GRND_FLR': '4'}) == 12
    assert building_height({'HEIGHT': '', 'GRND_FLR': None}) == 6


def test_find_fields():
    assert find_fields(['BD_MGT_SN', 'HEIGHT', 'GRND_FLR']) == ('HEIGHT', 'GRND_FLR')
    assert find_fields(['GRND_FLR']) == (None, 'GRND_FLR')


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
    assert layer['features'][0]['geometry']['type'] == 'Polygon'


def test_main_builds_mbtiles(tmp_path):
    shapefile = pytest.importorskip('shapefile')
    pytest.importorskip('pyproj')
    import sqlite3

    from tools.build_buildings import main
    src = tmp_path / 'src'
    src.mkdir()
    # 가상 건물 2동 (경위도 좌표로 만들어 --src-crs EPSG:4326 으로 읽는다)
    with shapefile.Writer(str(src / 'test'), shapeType=shapefile.POLYGON, encoding='cp949') as w:
        w.field('GRND_FLR', 'N')
        w.poly([[(127.0, 37.5), (127.0, 37.5001), (127.0001, 37.5001), (127.0001, 37.5), (127.0, 37.5)]])
        w.record(5)
        w.poly([[(127.0002, 37.5), (127.0002, 37.5001), (127.0003, 37.5001), (127.0003, 37.5), (127.0002, 37.5)]])
        w.record(None)
    out = tmp_path / 'buildings.mbtiles'
    assert main(['--src', str(src), '--out', str(out), '--src-crs', 'EPSG:4326']) == 0
    db = sqlite3.connect(out)
    rows = db.execute('SELECT zoom_level, tile_column, tile_row, tile_data FROM tiles').fetchall()
    assert [(z, x, y) for z, x, y, _ in rows] == [(14, 13971, 2 ** 14 - 1 - 6348)]
    mvt = pytest.importorskip('mapbox_vector_tile')
    hs = sorted(f['properties']['h'] for f in mvt.decode(gzip.decompress(rows[0][3]))['building']['features'])
    assert hs == [6, 15]
    assert dict(db.execute('SELECT name, value FROM metadata'))['maxzoom'] == '14'
    assert not (tmp_path / 'buildings.stage.sqlite').exists()


def _shp(src, records):
    """records: [(고리 목록 또는 None(빈 도형), 층수)] → 가상 SHP."""
    shapefile = pytest.importorskip('shapefile')
    src.mkdir(exist_ok=True)
    with shapefile.Writer(str(src / 'test'), shapeType=shapefile.POLYGON, encoding='cp949') as w:
        w.field('GRND_FLR', 'N')
        for rings, fl in records:
            if rings is None:
                w.null()
            else:
                w.poly(rings)
            w.record(fl)


GOOD = [(127.0, 37.5), (127.0, 37.5001), (127.0001, 37.5001), (127.0001, 37.5), (127.0, 37.5)]


def test_encode_skips_ring_with_too_few_points():
    pytest.importorskip('mapbox_vector_tile')
    bad = [(127.0, 37.5), (127.0001, 37.5)]  # 점 2개: shapely Polygon 이 ValueError 를 낸다
    data = encode_tile(14, 13971, 6348, [([bad], 9), ([GOOD], 30)])
    import mapbox_vector_tile as mvt
    assert [f['properties']['h'] for f in mvt.decode(gzip.decompress(data))['building']['features']] == [30]


def test_bad_records_are_skipped_not_fatal(tmp_path):
    pytest.importorskip('pyproj')
    import sqlite3

    from tools.build_buildings import main
    bad = [(127.0002, 37.5), (127.0003, 37.5), (127.0002, 37.5)]
    _shp(tmp_path / 'src', [(None, 3), ([bad], 3), ([GOOD], 5)])
    out = tmp_path / 'buildings.mbtiles'
    assert main(['--src', str(tmp_path / 'src'), '--out', str(out), '--src-crs', 'EPSG:4326']) == 0
    assert sqlite3.connect(out).execute('SELECT COUNT(*) FROM tiles').fetchone()[0] == 1


def test_failed_build_keeps_existing_file(tmp_path, monkeypatch):
    pytest.importorskip('pyproj')
    import tools.build_buildings as bb
    _shp(tmp_path / 'src', [([GOOD], 5)])
    out = tmp_path / 'buildings.mbtiles'
    out.write_bytes(b'old')

    def boom(*a, **k):
        raise RuntimeError('디스크 가득 참')
    monkeypatch.setattr(bb, 'encode_tile', boom)  # 타일 쓰기 단계에서 실패
    with pytest.raises(RuntimeError):
        bb.main(['--src', str(tmp_path / 'src'), '--out', str(out), '--src-crs', 'EPSG:4326'])
    assert out.read_bytes() == b'old'
    assert sorted(p.name for p in tmp_path.iterdir()) == ['buildings.mbtiles', 'src']


def test_warns_when_most_heights_fall_back_to_default(tmp_path, caplog):
    pytest.importorskip('pyproj')
    from tools.build_buildings import main
    _shp(tmp_path / 'src', [([GOOD], 0), ([GOOD], None)])
    with caplog.at_level('WARNING'):
        assert main(['--src', str(tmp_path / 'src'), '--out', str(tmp_path / 'b.mbtiles'), '--src-crs', 'EPSG:4326']) == 0
    assert any('6m' in r.message for r in caplog.records if r.levelname == 'WARNING')
