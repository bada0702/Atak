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
