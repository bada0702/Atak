"""Copernicus GLO-30(30m) 고도 자료를 게이트웨이용 1° 격자로 바꾼다 (준비 단계 도구).

목적: 지형도 등고선·3D 지형용 고도 타일의 원본을 만든다. 게이트웨이(gateway/dem.py)는 표준 라이브러리만으로 이 결과를 읽는다.

사용법:
  pip install -r gateway/tools/requirements-dem.txt      # rasterio — 이 도구에서만 쓴다
  python gateway/tools/build_dem.py --download --src <원본 폴더> --out <MOBILE_DEM_DIR> [--bbox 124,33,131,43]

  --download  원본 GeoTIFF 를 AWS Open Data(로그인 불필요)에서 받는다. **인터넷이 필요하다** — 폐쇄망 반입 전에 인터넷 PC 에서 실행한다.
              이미 받은 파일은 건너뛴다. 원본이 없는 칸(404)은 바다라서 건너뛴다.
  결과: <out>/glo30/N37E127.i16z (zlib 압축 int16 little-endian, 행 우선, 북→남·서→동) + index.json
        칸 이름은 남서 모서리 기준. 원본 GeoTIFF 는 지우지 않는다 (ATAK 용 DTED 변환에 다시 쓴다).

권한: 출력 폴더 쓰기 권한만 필요하다.
"""
import argparse
import json
import logging
import sys
import urllib.error
import urllib.request
import zlib
from array import array
from pathlib import Path

log = logging.getLogger('build_dem')

URL = ('https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N{lat:02d}_00_E{lon:03d}_00_DEM/'
       'Copernicus_DSM_COG_10_N{lat:02d}_00_E{lon:03d}_00_DEM.tif')
DEFAULT_BBOX = (124, 33, 131, 43)  # 서, 남, 동, 북 (도)


def tile_name(lat: int, lon: int) -> str:
    """남서 모서리 기준 칸 이름 (북위·동경만 — 한반도 범위)."""
    return f'N{lat:02d}E{lon:03d}'


def write_tile(out_dir: Path, name: str, values: array, width: int, height: int,
               grid: dict | None = None) -> None:
    """칸 하나를 압축해 쓰고 index.json 에 합친다.

    grid: 첫 화소(북서) 중심 좌표와 간격 {'lon0','lat0','dx','dy'}. 없으면 칸을 width×height 로 똑같이 나눈 화소의 중심으로 본다.
    (Copernicus 원본은 화소 중심이 정수 도 선에 놓이므로 실제 변환에서는 원본 좌표를 그대로 적는다 — 반 화소(15m) 어긋남 방지)"""
    d = out_dir / 'glo30'
    d.mkdir(parents=True, exist_ok=True)
    vals = array('h', values)
    if sys.byteorder != 'little':
        vals.byteswap()  # 파일은 늘 little-endian
    (d / f'{name}.i16z').write_bytes(zlib.compress(vals.tobytes(), 6))
    idx_path = d / 'index.json'
    idx = json.loads(idx_path.read_text(encoding='utf-8')) if idx_path.exists() else {'tiles': {}}
    idx['source'] = 'Copernicus GLO-30'
    idx['tiles'][name] = {'width': width, 'height': height, **(grid or {})}
    idx_path.write_text(json.dumps(idx, ensure_ascii=False, sort_keys=True), encoding='utf-8')


def download(src: Path, lat: int, lon: int) -> Path | None:
    path = src / f'{tile_name(lat, lon)}.tif'
    if path.exists():
        return path
    try:
        with urllib.request.urlopen(URL.format(lat=lat, lon=lon), timeout=120) as res:
            path.write_bytes(res.read())
    except urllib.error.HTTPError as e:
        if e.code in (403, 404):  # 원본이 없는 칸 = 바다
            return None
        raise
    return path


def convert(tif: Path) -> tuple[array, int, int, dict]:
    import rasterio  # 준비 도구에서만 필요 — 게이트웨이·테스트는 rasterio 없이 돈다

    with rasterio.open(tif) as ds:
        band = ds.read(1, masked=True).filled(0)
        h, w = band.shape
        vals = array('h', (max(-32768, min(32767, int(round(float(v))))) for v in band.ravel()))
        t = ds.transform
        lon0, lat0 = t * (0.5, 0.5)
        grid = {'lon0': lon0, 'lat0': lat0, 'dx': t.a, 'dy': -t.e}
    return vals, w, h, grid


def main() -> None:
    logging.basicConfig(level=logging.INFO, format='%(message)s')
    p = argparse.ArgumentParser(description='Copernicus GLO-30 → 게이트웨이 1° 고도 격자')
    p.add_argument('--src', type=Path, required=True, help='원본 GeoTIFF 폴더')
    p.add_argument('--out', type=Path, required=True, help='MOBILE_DEM_DIR (glo30/ 이 그 아래 생긴다)')
    p.add_argument('--download', action='store_true', help='원본을 인터넷에서 받는다')
    p.add_argument('--bbox', default=','.join(map(str, DEFAULT_BBOX)), help='서,남,동,북 (정수 도)')
    a = p.parse_args()
    west, south, east, north = (int(v) for v in a.bbox.split(','))
    a.src.mkdir(parents=True, exist_ok=True)
    for lat in range(south, north):
        for lon in range(west, east):
            name = tile_name(lat, lon)
            tif = download(a.src, lat, lon) if a.download else a.src / f'{name}.tif'
            if tif is None or not tif.exists():
                log.info('%s: 원본 없음 (바다) — 건너뜀', name)
                continue
            vals, w, h, grid = convert(tif)
            write_tile(a.out, name, vals, w, h, grid)
            log.info('%s: %dx%d 변환', name, w, h)


if __name__ == '__main__':
    main()
