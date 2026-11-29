"""3D 건물 타일 (국가 건물 자료로 만든 buildings.mbtiles — tools/build_buildings.py 가 만든다).

표준 라이브러리 sqlite3 로 읽기만 한다. 파일이 없으면 available=False 이고, 단말은 OSM 건물로 3D 를 그린다.
"""
import logging
import sqlite3
import threading
from pathlib import Path

log = logging.getLogger('gateway.buildings')

ZOOM = 14  # 타일은 단계 14 만 있다 (더 확대하면 지도가 늘려 쓴다)


class BuildingTiles:
    def __init__(self, path: Path):
        self.path = path
        self._conn: sqlite3.Connection | None = None
        self._lock = threading.Lock()

    @property
    def available(self) -> bool:
        return self.path.is_file()

    def tile(self, z: int, x: int, y: int) -> bytes | None:
        """XYZ 타일 바이트 (mbtiles 는 TMS y). 파일·타일이 없으면 None."""
        if not self.available:
            return None
        with self._lock:
            if self._conn is None:
                self._conn = sqlite3.connect(f'file:{self.path.resolve()}?mode=ro', uri=True, check_same_thread=False)
            try:
                row = self._conn.execute(
                    'SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?',
                    (z, x, 2 ** z - 1 - y)).fetchone()
            except sqlite3.Error as e:
                log.error('건물 타일 읽기 오류 (%d/%d/%d): %s', z, x, y, e)
                return None
        return bytes(row[0]) if row and row[0] else None
