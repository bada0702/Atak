"""지형 고도 타일 (3D 지도·등고선용) — 고도 격자로 그 자리에서 만든다.

- 원본 1 (우선): <dem_dir>/glo30/ — Copernicus GLO-30(약 30m), 1° 칸마다 zlib 압축 int16 (tools/build_dem.py 가 만든다).
  칸은 필요할 때 풀고 최근 GLO30_CACHE 칸만 메모리에 둔다 (한반도 전체는 압축 전 약 1.8GB).
- 원본 2 (GLO-30 이 없는 곳): athena_v4/map/bathymetry/depth_i16.bin (+ .json). GEBCO 2026, 15초(약 460m) 격자, 한반도 주변.
  값은 고도 m (음수 = 수심).
- 출력: 256px Terrarium PNG (MapLibre raster-dem encoding 'terrarium'): 고도 = R*256 + G + B/256 - 32768.
- 3D 지형은 육지만 올린다 (sea=False 면 바다는 0m). 바다까지 수심으로 내리면 해상 표적·항로가 해저에 붙어 보인다.
- 격자 밖은 평평한(0m) 타일. 외부 패키지(numpy·Pillow) 없이 표준 라이브러리만 쓴다.
"""
import json
import math
import struct
import sys
import zlib
from array import array
from collections import OrderedDict
from pathlib import Path

TILE = 256
MAX_ZOOM = 12  # GLO-30(약 30m) ≈ 단계 12 화소 크기. 그보다 자세한 단계는 지도가 늘려 쓴다
GLO30_CACHE = 4  # 메모리에 둘 GLO-30 칸 수 (칸 하나 3600×3600 int16 ≈ 26MB)
# 이 단계 이하는 화소(약 480m 이상)가 GEBCO 간격과 비슷해 GEBCO 를 쓴다. 타일 한 줄이 1° 칸 5~7개를 지나
# 캐시(4칸)를 넘으면 칸을 계속 버렸다 다시 풀어 타일 하나에 수 분이 걸리기 때문이다 (GEBCO 가 없을 때만 GLO-30).
GLO30_MIN_ZOOM = 9


class Dem:
    def __init__(self, base: Path, hi_dir: Path | None = None):
        self.base = base
        self.hi_dir = hi_dir if hi_dir is not None else base / 'glo30'
        self._grid: array | None = None
        self.meta: dict | None = None
        self.error: str | None = None
        self._hi_index: dict | None = None
        self._hi_cells: OrderedDict[str, array] = OrderedDict()

    @property
    def available(self) -> bool:
        return self._load_hi() or self._load()

    def _load_hi(self) -> bool:
        """GLO-30 칸 목록만 읽는다 (격자는 필요할 때)."""
        if self._hi_index is None:
            try:
                self._hi_index = json.loads((self.hi_dir / 'index.json').read_text(encoding='utf-8'))['tiles']
            except (OSError, ValueError, KeyError):
                self._hi_index = {}
        return bool(self._hi_index)

    def _hi_cell(self, name: str) -> array:
        cell = self._hi_cells.get(name)
        if cell is None:
            cell = array('h')
            cell.frombytes(zlib.decompress((self.hi_dir / f'{name}.i16z').read_bytes()))
            if sys.byteorder != 'little':
                cell.byteswap()  # 파일은 little-endian
            self._hi_cells[name] = cell
            if len(self._hi_cells) > GLO30_CACHE:
                self._hi_cells.popitem(last=False)
        else:
            self._hi_cells.move_to_end(name)
        return cell

    def _hi_elevation(self, lat: float, lon: float) -> float | None:
        """GLO-30 쌍선형 고도. 그 칸이 없으면 None. 칸 가장자리에서는 칸 안 화소로 자른다."""
        if not self._load_hi():
            return None
        la, lo = math.floor(lat), math.floor(lon)
        name = f'N{la:02d}E{lo:03d}'
        info = self._hi_index.get(name)
        if info is None:
            return None
        w, h = info['width'], info['height']
        lon0, lat0 = info.get('lon0', lo + 0.5 / w), info.get('lat0', la + 1 - 0.5 / h)
        dx, dy = info.get('dx', 1 / w), info.get('dy', 1 / h)
        g = self._hi_cell(name)
        fx = min(max((lon - lon0) / dx, 0.0), w - 1)
        fy = min(max((lat0 - lat) / dy, 0.0), h - 1)
        return _bilinear(g, w, h, fx, fy)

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

    def elevation(self, lat: float, lon: float, hi: bool = True) -> float | None:
        """쌍선형 보간 고도(m). GLO-30 이 있으면 그것(hi=False 면 건너뜀), 없으면 GEBCO. 둘 다 밖이면 None."""
        e = self._hi_elevation(lat, lon) if hi else None
        if e is not None or not self._load():
            return e
        m, g = self.meta, self._grid
        fx = (lon - m['lon_left']) / m['step']
        fy = (m['lat_top'] - lat) / m['step']
        w, h = m['width'], m['height']
        if not (0 <= fx <= w - 1 and 0 <= fy <= h - 1):
            return None
        return _bilinear(g, w, h, fx, fy)

    def tile_png(self, z: int, x: int, y: int, sea: bool = False) -> bytes:
        if not self.available:
            raise RuntimeError(self.error or '고도 자료 없음')
        hi = z >= GLO30_MIN_ZOOM or not self._load()
        n = 2 ** z
        lons = [(x + (i + 0.5) / TILE) / n * 360 - 180 for i in range(TILE)]
        rows = []
        for j in range(TILE):
            lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + (j + 0.5) / TILE) / n))))
            row = bytearray(b'\x00')  # PNG 필터: 없음
            for lon in lons:
                e = self.elevation(lat, lon, hi)
                if e is None or (not sea and e < 0):
                    e = 0.0
                v = int(round((e + 32768) * 256))
                row += bytes(((v >> 16) & 255, (v >> 8) & 255, v & 255))
            rows.append(bytes(row))
        return _png(TILE, TILE, b''.join(rows))


def _bilinear(g: array, w: int, h: int, fx: float, fy: float) -> float:
    x0, y0 = int(fx), int(fy)
    x1, y1 = min(x0 + 1, w - 1), min(y0 + 1, h - 1)
    tx, ty = fx - x0, fy - y0
    r0, r1 = y0 * w, y1 * w
    top = g[r0 + x0] * (1 - tx) + g[r0 + x1] * tx
    bot = g[r1 + x0] * (1 - tx) + g[r1 + x1] * tx
    return top * (1 - ty) + bot * ty


def _png(w: int, h: int, raw: bytes) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xFFFFFFFF)
    ihdr = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)  # 8bit RGB
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b'')
