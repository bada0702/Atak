import json

import pytest
import struct
import zlib
from array import array

from fastapi.testclient import TestClient

from gateway.app import create_app
from gateway.auth import hash_password
from gateway.config import Settings
from gateway.dem import Dem
from gateway.store import Store
from tools.build_dem import write_tile


def _grid(tmp_path):
    """4x3 격자: 북서 모서리 (38N, 126E), 1도 간격. 값 = 고도 m (음수 = 수심)."""
    vals = [100, 200, 300, 400,
            -50, 0, 500, 800,
            -100, -10, 10, 1000]
    (tmp_path / 'depth_i16.json').write_text(json.dumps(
        {'width': 4, 'height': 3, 'lat_top': 38.0, 'lon_left': 126.0, 'step': 1.0}), encoding='utf-8')
    a = array('h', vals)
    if struct.pack('=h', 1) != struct.pack('<h', 1):
        a.byteswap()
    (tmp_path / 'depth_i16.bin').write_bytes(a.tobytes())
    return Dem(tmp_path)


def _decode(png: bytes):
    """Terrarium PNG → 고도 행렬 (필터 0 RGB 만)."""
    assert png[:8] == b'\x89PNG\r\n\x1a\n'
    pos, w, h, idat = 8, 0, 0, b''
    while pos < len(png):
        n = struct.unpack('>I', png[pos:pos + 4])[0]
        kind, data = png[pos + 4:pos + 8], png[pos + 8:pos + 8 + n]
        if kind == b'IHDR':
            w, h = struct.unpack('>II', data[:8])
        elif kind == b'IDAT':
            idat += data
        pos += 12 + n
    raw = zlib.decompress(idat)
    rows = []
    for j in range(h):
        r = raw[j * (w * 3 + 1) + 1:(j + 1) * (w * 3 + 1)]
        rows.append([r[i] * 256 + r[i + 1] + r[i + 2] / 256 - 32768 for i in range(0, w * 3, 3)])
    return rows


def test_elevation_interpolates_and_bounds(tmp_path):
    d = _grid(tmp_path)
    assert d.available
    assert d.elevation(38.0, 126.0) == 100
    assert d.elevation(37.0, 128.0) == 500
    assert d.elevation(37.5, 126.5) == (100 + 200 - 50 + 0) / 4
    assert d.elevation(39.0, 126.0) is None and d.elevation(37.0, 130.0) is None


def test_tile_is_terrarium_land_only(tmp_path):
    d = _grid(tmp_path)
    rows = _decode(d.tile_png(0, 0, 0))
    assert len(rows) == 256 and len(rows[0]) == 256
    flat = [v for r in rows for v in r]
    assert min(flat) == 0  # 바다(음수)와 격자 밖은 0m
    assert 0 < max(flat) <= 1000
    sea = _decode(d.tile_png(0, 0, 0, sea=True))
    assert min(v for r in sea for v in r) < 0  # sea=True 면 수심도 담는다


def test_missing_grid_reports_error(tmp_path):
    d = Dem(tmp_path / 'none')
    assert not d.available and d.error


def test_api_serves_and_caches_dem_tile(tmp_path):
    store = Store(tmp_path / 'm.db')
    store.add_unit('U', '부대', 'vessel')
    store.add_user('u', '대원', 'U', hash_password('pw-12345678'))
    grid_dir = tmp_path / 'grid'
    grid_dir.mkdir()
    _grid(grid_dir)
    settings = Settings(athena_url='http://127.0.0.1:1', data_dir=tmp_path, app_dist=tmp_path / 'none', dem_dir=grid_dir)
    with TestClient(create_app(settings, store=store, start_upstream=False)) as c:
        h = {'Authorization': f"Bearer {c.post('/api/auth/login', json={'username': 'u', 'password': 'pw-12345678'}).json()['token']}"}
        assert c.get('/tiles/dem/0/0/0').status_code == 401
        res = c.get('/tiles/dem/0/0/0', headers=h)
        assert res.status_code == 200 and res.headers['content-type'] == 'image/png' and res.content[:4] == b'\x89PNG'
        assert (tmp_path / 'tiles' / 'dem2' / '0' / '0' / '0.png').exists()
        assert c.get('/tiles/dem/0/0/0?v=2', headers=h).status_code == 200  # 단말은 자료 판을 주소에 붙인다
        assert c.get('/tiles/dem/12/0/0', headers=h).status_code == 200  # GLO-30 30m ≈ 단계 12
        assert c.get('/tiles/dem/13/0/0', headers=h).status_code == 404  # 자료보다 자세한 단계
        assert c.get('/tiles/dem/1/5/0', headers=h).status_code == 404


def test_glo30_takes_priority(tmp_path):
    _grid(tmp_path)
    write_tile(tmp_path, 'N37E126', array('h', [1000] * 4), 2, 2)
    assert Dem(tmp_path).elevation(37.5, 126.5) == pytest.approx(1000)


def test_glo30_interpolates_within_tile(tmp_path):
    # 2x2 칸: 북쪽 줄 0·100, 남쪽 줄 200·300. 화소 중심 사이에서 쌍선형
    write_tile(tmp_path, 'N37E126', array('h', [0, 100, 200, 300]), 2, 2)
    d = Dem(tmp_path)
    assert d.elevation(37.75, 126.25) == pytest.approx(0)      # 북서 화소 중심
    assert d.elevation(37.25, 126.75) == pytest.approx(300)    # 남동 화소 중심
    assert d.elevation(37.5, 126.5) == pytest.approx(150)


def test_falls_back_to_gebco_outside_glo30(tmp_path):
    gebco = _grid(tmp_path).elevation(37.5, 128.5)
    write_tile(tmp_path, 'N37E126', array('h', [1000] * 4), 2, 2)
    assert Dem(tmp_path).elevation(37.5, 128.5) == pytest.approx(gebco)


def test_missing_tile_is_sea_level(tmp_path):
    write_tile(tmp_path, 'N37E126', array('h', [1000] * 4), 2, 2)  # GEBCO 없음
    d = Dem(tmp_path)
    assert d.available
    assert d.elevation(38.5, 127.5) is None
    rows = _decode(d.tile_png(12, 3500, 1500))                       # 자료 밖도 예외 없이 평평한 타일
    assert {v for r in rows for v in r} == {0}


def test_glo30_uses_recorded_pixel_grid(tmp_path):
    # Copernicus 원본처럼 화소 중심이 정수 도 선에 놓인 경우
    write_tile(tmp_path, 'N37E126', array('h', [0, 100, 200, 300]), 2, 2,
               {'lon0': 126.0, 'lat0': 38.0, 'dx': 0.5, 'dy': 0.5})
    d = Dem(tmp_path)
    assert d.elevation(37.999, 126.0) == pytest.approx(0, abs=1)
    assert d.elevation(37.5, 126.5) == pytest.approx(300)


def test_low_zoom_uses_gebco_not_glo30(tmp_path):
    # 단계 8 이하는 화소가 GEBCO 간격만큼 커서 GLO-30 칸을 풀 이유가 없다 (칸을 계속 버렸다 다시 풀어 타일 하나에 수 분 걸림)
    _grid(tmp_path)
    write_tile(tmp_path, 'N37E126', array('h', [5000] * 4), 2, 2)
    d = Dem(tmp_path)
    assert max(v for r in _decode(d.tile_png(6, 54, 24)) for v in r) < 5000   # GEBCO 최고 1000m
    assert not d._hi_cells                                                    # GLO-30 칸을 풀지 않음
    assert max(v for r in _decode(d.tile_png(9, 435, 198)) for v in r) == 5000  # 단계 9 부터는 GLO-30


def test_low_zoom_without_gebco_still_uses_glo30(tmp_path):
    write_tile(tmp_path, 'N37E126', array('h', [5000] * 4), 2, 2)
    assert max(v for r in _decode(Dem(tmp_path).tile_png(6, 54, 24)) for v in r) == 5000
