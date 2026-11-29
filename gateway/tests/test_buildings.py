import gzip
import sqlite3

import pytest
from fastapi.testclient import TestClient

from gateway.app import create_app
from gateway.auth import hash_password
from gateway.buildings import BuildingTiles
from gateway.config import Settings
from gateway.store import Store

PASSWORD = 'test-password-1'
PBF = b'\x1a\x05hello'  # 가상 타일 바이트


def make_mbtiles(path, tiles):
    """tiles: {(z, x, y_xyz): bytes} → TMS y 로 저장한 mbtiles."""
    db = sqlite3.connect(path)
    db.execute('CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)')
    for (z, x, y), data in tiles.items():
        db.execute('INSERT INTO tiles VALUES (?,?,?,?)', (z, x, 2 ** z - 1 - y, data))
    db.commit()
    db.close()


def make_client(tmp_path, bld_file):
    store = Store(tmp_path / 'm.db')
    store.add_unit('K2', '고속정 K-2', 'vessel', callsign='갈매기 1')
    store.add_user('k2', 'K-2 정장', 'K2', hash_password(PASSWORD), '갈매기 1', 'leader')
    settings = Settings(athena_url='http://127.0.0.1:1', data_dir=tmp_path, app_dist=tmp_path / 'none',
                        dem_dir=tmp_path / 'dem', buildings_file=bld_file)
    return TestClient(create_app(settings, store=store, start_upstream=False))


def token(client):
    res = client.post('/api/auth/login', json={'username': 'k2', 'password': PASSWORD})
    return res, {'Authorization': f'Bearer {res.json()["token"]}'}


@pytest.fixture
def client(tmp_path):
    d = tmp_path / 'with'
    d.mkdir()
    f = d / 'buildings.mbtiles'
    make_mbtiles(f, {(14, 13971, 6348): gzip.compress(PBF)})
    with make_client(d, f) as c:
        yield c


@pytest.fixture
def client_no_bld(tmp_path):
    d = tmp_path / 'without'
    d.mkdir()
    with make_client(d, d / 'none.mbtiles') as c:
        yield c


def test_reader_flips_y(tmp_path):
    f = tmp_path / 'b.mbtiles'
    make_mbtiles(f, {(14, 13971, 6348): PBF})
    bt = BuildingTiles(f)
    assert bt.available
    assert bt.tile(14, 13971, 6348) == PBF
    assert bt.tile(14, 13971, 6349) is None


def test_reader_without_file(tmp_path):
    bt = BuildingTiles(tmp_path / 'none.mbtiles')
    assert not bt.available
    assert bt.tile(14, 1, 1) is None


def test_bld_tile_needs_token(client):
    assert client.get('/tiles/bld/14/13971/6348').status_code == 401


def test_bld_tile_serves_plain_pbf(client):
    _, h = token(client)
    res = client.get('/tiles/bld/14/13971/6348', headers=h)
    assert res.status_code == 200
    assert res.content == PBF
    assert res.headers['content-type'] == 'application/x-protobuf'


def test_bld_tile_missing_is_204(client):
    _, h = token(client)
    assert client.get('/tiles/bld/14/13971/6349', headers=h).status_code == 204


def test_bld_tile_without_file_is_204(client_no_bld):
    _, h = token(client_no_bld)
    res = client_no_bld.get('/tiles/bld/14/13971/6348', headers=h)
    assert res.status_code == 204
    # 자료가 없어서 빈 것은 단말에 남기지 않는다 (나중에 자료를 넣으면 바로 보이게)
    assert 'no-store' in res.headers['cache-control']


def test_bld_tile_empty_cell_is_cached(client):
    _, h = token(client)
    res = client.get('/tiles/bld/14/13971/6349', headers=h)
    assert res.status_code == 204
    assert 'no-store' not in res.headers['cache-control']


def test_bld_tile_bad_zoom_404(client):
    _, h = token(client)
    assert client.get('/tiles/bld/13/1/1', headers=h).status_code == 404
    assert client.get('/tiles/bld/14/99999/1', headers=h).status_code == 404


def test_login_reports_buildings(client, client_no_bld):
    assert token(client)[0].json()['buildings'] is True
    assert token(client_no_bld)[0].json()['buildings'] is False


def test_empty_file_is_not_available(tmp_path):
    f = tmp_path / 'b.mbtiles'
    f.write_bytes(b'')
    assert not BuildingTiles(f).available


def test_file_without_tiles_table_is_not_available(tmp_path):
    f = tmp_path / 'b.mbtiles'
    sqlite3.connect(f).execute('CREATE TABLE metadata (name TEXT, value TEXT)').connection.commit()
    bt = BuildingTiles(f)
    assert not bt.available
    assert bt.tile(14, 1, 1) is None


def test_garbage_file_is_not_available(tmp_path):
    f = tmp_path / 'b.mbtiles'
    f.write_bytes(b'not a database' * 100)
    assert not BuildingTiles(f).available
