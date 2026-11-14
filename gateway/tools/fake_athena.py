"""개발용 가짜 ATHENA — ATHENA 본체 없이 게이트웨이·앱을 돌려 보기 위한 것.

ATHENA 와 같은 모양으로:
  - /ws         : 접속 시와 1초마다 targets_update(전체 목록)를 보낸다. 표적은 침로·속력대로 움직인다.
  - /tile_server: ATHENA 의 map/*.mbtiles 를 그대로 읽어 준다 (src=asia|sat, XYZ 요청 → TMS 조회).

실행: python tools/fake_athena.py --port 5901 [--map-dir D:/개발/athena_v4/map]
게이트웨이: ATHENA_URL=http://127.0.0.1:5901 python -m gateway
"""
import argparse
import asyncio
import gzip
import math
import sqlite3
import time
from datetime import datetime
from pathlib import Path

import uvicorn
from fastapi import FastAPI, Query, WebSocket, WebSocketDisconnect
from fastapi.responses import Response

DEFAULT_MAP_DIR = Path(__file__).resolve().parents[3] / 'athena_v4' / 'map'

# 시안의 상황: 경계선 B 로 접근하는 미식별 T-031, 상선, 무인체, 기함. 마지막 적 표적은 작전구역 밖.
SCENARIO = [
    dict(id='own_ship_01', tn='자함', name='기함 해송', type='ship', status='friendly', lat=37.402, lon=125.977, hdg=45, kn=18),
    dict(id='T-031', tn='T031', name='미식별 수상접촉', type='ship', status='unidentified', lat=37.438, lon=125.987, hdg=330, kn=22),
    dict(id='AIS-4402', tn='A4402', name='AIS 4402 상선', type='ship', status='neutral', lat=37.35, lon=126.05, hdg=200, kn=12),
    dict(id='USV-1', tn='U0001', name='USV-1 물개', type='ship', status='friendly', lat=37.46, lon=126.08, hdg=90, kn=9),
    dict(id='UAV-1', tn='V0001', name='UAV-1 매 1', type='aircraft', status='friendly', lat=37.44, lon=125.99, hdg=300, kn=60, alt=300),
    dict(id='UAV-2', tn='V0002', name='UAV-2 매 2', type='aircraft', status='friendly', lat=37.50, lon=125.95, hdg=200, kn=45, alt=250),
    dict(id='E-101', tn='3N753', name='적 고속정', type='ship', status='enemy', lat=37.52, lon=125.80, hdg=150, kn=28),
    dict(id='E-900', tn='3N760', name='적 함정 (작전구역 밖)', type='ship', status='enemy', lat=38.6, lon=124.6, hdg=180, kn=12),
]


def positions(t0: float, now: float) -> list[dict]:
    hours = (now - t0) / 3600.0
    out = []
    for s in SCENARIO:
        # UAV 는 원을 그리며 선회, 나머지는 직진
        hdg = (s['hdg'] + (now - t0) * 3) % 360 if s['type'] == 'aircraft' else s['hdg']
        dist_nm = s['kn'] * hours
        lat = s['lat'] + dist_nm * math.cos(math.radians(s['hdg'])) / 60.0
        lon = s['lon'] + dist_nm * math.sin(math.radians(s['hdg'])) / (60.0 * math.cos(math.radians(s['lat'])))
        out.append({'id': s['id'], 'tn': s['tn'], 'name': s['name'], 'type': s['type'], 'status': s['status'],
                    'latitude': lat, 'longitude': lon, 'speed': s['kn'], 'heading': round(hdg),
                    'altitude': s.get('alt', 0), 'source_type': 'simulator',
                    'threat_score': 72 if s['status'] == 'enemy' else 35 if s['status'] == 'unidentified' else 0,
                    'last_update': datetime.now().isoformat(timespec='seconds'),
                    'track_info': {'note': '상세 정보 — 게이트웨이가 걸러야 함'}, 'weapons': '76mm'})
    return out


def create_app(map_dir: Path) -> FastAPI:
    app = FastAPI()
    t0 = time.time()
    dbs: dict[str, sqlite3.Connection] = {}
    files = {'asia': ('asia.mbtiles', 'application/x-protobuf'), 'sat': ('satellite.mbtiles', 'image/jpeg')}

    @app.websocket('/ws')
    async def ws(socket: WebSocket):
        await socket.accept()
        try:
            while True:
                await socket.send_json({'action': 'targets_update', 'data': positions(t0, time.time())})
                await asyncio.sleep(1.0)
        except (WebSocketDisconnect, RuntimeError):
            pass

    @app.get('/tile_server')
    def tile(src: str = Query('asia'), z: int = 0, x: int = 0, y: int = 0):
        name, media = files.get(src, files['asia'])
        if name not in dbs:
            dbs[name] = sqlite3.connect(f'file:{map_dir / name}?mode=ro', uri=True, check_same_thread=False)
        row = dbs[name].execute('SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?',
                                (z, x, 2 ** z - 1 - y)).fetchone()
        if not row:
            return Response(status_code=204)
        data = bytes(row[0])
        if data[:2] == b'\x1f\x8b':
            data = gzip.decompress(data)
        return Response(data, media_type=media)

    return app


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=5901)
    parser.add_argument('--map-dir', type=Path, default=DEFAULT_MAP_DIR)
    args = parser.parse_args()
    print(f'가짜 ATHENA http://127.0.0.1:{args.port} · 지도 {args.map_dir}')
    uvicorn.run(create_app(args.map_dir), host='127.0.0.1', port=args.port, log_level='warning')
