"""지형 고도 타일 (3D 지도용) — ATHENA v4 의 GEBCO 고도 격자로 그 자리에서 만든다.

- 원본: athena_v4/map/bathymetry/depth_i16.bin (+ .json). GEBCO 2026, 15초(약 460m) 격자, 한반도 주변.
  값은 고도 m (음수 = 수심).
- 출력: 256px Terrarium PNG (MapLibre raster-dem encoding 'terrarium'): 고도 = R*256 + G + B/256 - 32768.
- 3D 지형은 육지만 올린다 (sea=False 면 바다는 0m). 바다까지 수심으로 내리면 해상 표적·항로가 해저에 붙어 보인다.
- 격자 밖은 평평한(0m) 타일. 외부 패키지(numpy·Pillow) 없이 표준 라이브러리만 쓴다.
"""
import json
import math
import struct
import zlib
from array import array
from pathlib import Path

TILE = 256
MAX_ZOOM = 11  # 격자 간격(약 460m)보다 자세한 단계는 의미가 없다 — 지도는 이 위로 늘려 쓴다


class Dem:
    def __init__(self, base: Path):
        self.base = base
        self._grid: array | None = None
        self.meta: dict | None = None
        self.error: str | None = None

    @property
    def available(self) -> bool:
        return self._load()

    def _load(self) -> bool:
        if self._grid is not None:
            return True
        if self.error:
            return False
        try:
            meta = json.loads((self.base / 'depth_i16.json').read_text(encoding='utf-8'))
            grid = array('h')
            with open(self.base / 'depth_i16.bin', 'rb') as f:
                grid.frombytes(f.read())
            if grid.itemsize != 2 or len(grid) != meta['width'] * meta['height']:
                raise ValueError('격자 크기가 설명과 다릅니다')
            if struct.pack('=h', 1) != struct.pack('<h', 1):
                grid.byteswap()  # 파일은 little-endian
            self._grid, self.meta = grid, meta
            return True
        except (OSError, ValueError, KeyError) as e:
            self.error = f'{type(e).__name__}: {e}'
            return False

    def elevation(self, lat: float, lon: float) -> float | None:
        """쌍선형 보간 고도(m). 격자 밖이면 None."""
        m, g = self.meta, self._grid
        fx = (lon - m['lon_left']) / m['step']
        fy = (m['lat_top'] - lat) / m['step']
        w, h = m['width'], m['height']
        if not (0 <= fx <= w - 1 and 0 <= fy <= h - 1):
            return None
        x0, y0 = int(fx), int(fy)
        x1, y1 = min(x0 + 1, w - 1), min(y0 + 1, h - 1)
        tx, ty = fx - x0, fy - y0
        r0, r1 = y0 * w, y1 * w
        top = g[r0 + x0] * (1 - tx) + g[r0 + x1] * tx
        bot = g[r1 + x0] * (1 - tx) + g[r1 + x1] * tx
        return top * (1 - ty) + bot * ty

    def tile_png(self, z: int, x: int, y: int, sea: bool = False) -> bytes:
        if not self._load():
            raise RuntimeError(self.error or '고도 자료 없음')
        n = 2 ** z
        lons = [(x + (i + 0.5) / TILE) / n * 360 - 180 for i in range(TILE)]
        rows = []
        for j in range(TILE):
            lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + (j + 0.5) / TILE) / n))))
            row = bytearray(b'\x00')  # PNG 필터: 없음
            for lon in lons:
                e = self.elevation(lat, lon)
                if e is None or (not sea and e < 0):
                    e = 0.0
                v = int(round((e + 32768) * 256))
                row += bytes(((v >> 16) & 255, (v >> 8) & 255, v & 255))
            rows.append(bytes(row))
        return _png(TILE, TILE, b''.join(rows))


def _png(w: int, h: int, raw: bytes) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xFFFFFFFF)
    ihdr = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)  # 8bit RGB
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b'')
