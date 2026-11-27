import json
import zlib
from array import array

from tools.build_dem import tile_name, write_tile


def test_tile_name():
    assert tile_name(37, 127) == 'N37E127'
    assert tile_name(33, 124) == 'N33E124'


def test_write_tile_roundtrip(tmp_path):
    vals = array('h', [100, 200, -5, 1950])
    write_tile(tmp_path, 'N37E127', vals, 2, 2)
    raw = zlib.decompress((tmp_path / 'glo30' / 'N37E127.i16z').read_bytes())
    assert array('h', raw).tolist() == [100, 200, -5, 1950]  # little-endian 기계 기준
    idx = json.loads((tmp_path / 'glo30' / 'index.json').read_text(encoding='utf-8'))
    assert idx['tiles']['N37E127'] == {'width': 2, 'height': 2}


def test_write_tile_merges_index(tmp_path):
    write_tile(tmp_path, 'N37E127', array('h', [1]), 1, 1)
    write_tile(tmp_path, 'N38E127', array('h', [2]), 1, 1)
    idx = json.loads((tmp_path / 'glo30' / 'index.json').read_text(encoding='utf-8'))
    assert set(idx['tiles']) == {'N37E127', 'N38E127'}
