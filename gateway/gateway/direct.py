"""ATHENA v4 직접 연동 프로바이더 (Fallback & Direct Integration).

ATHENA v4 본체(포트 5001) 프로세스가 실행되어 있지 않더라도,
D:\\개발\\athena_v4 의 실제 데이터(MySQL DB, MBTiles 타일, 기상 관측 등)를
직접 읽어 모바일 게이트웨이에 실시간으로 공급한다.
"""
import logging
import os
import sqlite3
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any

log = logging.getLogger('gateway.direct')

DEFAULT_V4_PATH = Path(r'D:\개발\athena_v4')


def _find_v4_root() -> Path:
    env_p = os.environ.get('ATHENA_V4_DIR')
    if env_p and Path(env_p).is_dir():
        return Path(env_p)
    if DEFAULT_V4_PATH.is_dir():
        return DEFAULT_V4_PATH
    # 상대 경로 탐색
    for cand in [Path('../athena_v4'), Path('../../athena_v4')]:
        if cand.is_dir():
            return cand.resolve()
    return DEFAULT_V4_PATH


def _is_mysql_live(host: str = '127.0.0.1', port: int = 3306) -> bool:
    """MySQL 포트(3306) 연결 가능 여부를 0.05초 이내로 신속 확인하여 타임아웃 지연 방지."""
    import socket
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(0.05)
    try:
        return s.connect_ex((host, port)) == 0
    except Exception:
        return False
    finally:
        try:
            s.close()
        except Exception:
            pass


class DirectProvider:
    def __init__(self, v4_root: Path | None = None):
        self.v4_root = v4_root or _find_v4_root()
        self.backend_dir = self.v4_root / 'backend_new'
        self.map_dir = self.v4_root / 'map'
        self._available = False
        self._db_client = None
        self._orders = None
        self._incidents = None
        self._environment = None
        self._tile_dbs: dict[str, sqlite3.Connection] = {}
        self._last_targets: list[dict] = []
        self._last_db_poll: float = 0.0
        self._ships_db: dict[str, dict] = {}

        self._init_modules()
        self._load_ships_db()

    def _load_ships_db(self) -> None:
        """한국 해군 함정 제원 CSV 로드 (D:\\개발\\athena_v4\\db\\rok_navy_ships_updated.csv)."""
        csv_path = self.v4_root / 'db' / 'rok_navy_ships_updated.csv'
        if not csv_path.is_file():
            return
        import csv
        try:
            with open(csv_path, encoding='cp949', errors='ignore') as f:
                r = csv.DictReader(f)
                for row in r:
                    name = (row.get('함명') or '').strip()
                    if name:
                        self._ships_db[name] = {
                            'class': row.get('함급', ''),
                            'type': row.get('함종', ''),
                            'hull': row.get('함번', ''),
                            'disp': row.get('배수량', ''),
                            'length': row.get('전장', ''),
                            'width': row.get('선폭', ''),
                            'draft': row.get('흘수', ''),
                            'prop': row.get('추진', ''),
                            'speed': row.get('속력', ''),
                            'range': row.get('항속거리', ''),
                            'crew': row.get('승조원', ''),
                            'weapon1': row.get('무장1', ''),
                            'weapon2': row.get('무장2', ''),
                        }
            log.info('함정 제원 DB %d척 로드 완료', len(self._ships_db))
        except Exception as e:
            log.warning('함정 제원 CSV 로드 오류: %s', e)

    def _init_modules(self) -> None:
        if not self.backend_dir.is_dir():
            log.warning('ATHENA v4 backend_new 디렉토리를 찾을 수 없습니다: %s', self.backend_dir)
            return

        backend_str = str(self.backend_dir.resolve())
        if backend_str not in sys.path:
            sys.path.insert(0, backend_str)

        try:
            import db_client
            import orders
            import incidents
            import environment

            self._db_client = db_client
            self._orders = orders
            self._incidents = incidents
            self._environment = environment
            self._available = True
            log.info('ATHENA v4 직접 연동 모듈 로드 성공: %s', self.v4_root)
        except Exception as e:
            log.warning('ATHENA v4 직접 연동 모듈 로드 실패: %s', e)

    @property
    def is_available(self) -> bool:
        return self._available

    # ── 표적 조회 ──
    def _enrich_target(self, t: dict) -> dict:
        """실제 자료로 알 수 있는 것만 붙인다.

        - NLL 거리: ATHENA nll_engine 으로 계산한 값
        - 아군 함정 제원: ATHENA 함정 제원표(CSV)에 함명이 정확히 일치할 때만
        적 제원·무장·위협도·ROE 처럼 근거 없는 값은 만들지 않는다 (ATHENA 가 준 값만 그대로 둔다).
        """
        try:
            lat = float(t.get('latitude') or 0.0)
            lon = float(t.get('longitude') or 0.0)
        except (ValueError, TypeError):
            lat, lon = 0.0, 0.0
        if lat and lon and t.get('nll_dist_km') is None:
            try:
                from core.nll_engine import min_nll_dist_km, is_south_of_nll
                t['nll_dist_km'] = round(min_nll_dist_km(lat, lon), 1)
                t['is_south'] = is_south_of_nll(lat, lon)
            except Exception:
                pass

        if t.get('status') == 'friendly':
            name = str(t.get('name') or '').strip()
            ship = self._ships_db.get(name) or (self._ships_db.get(name[:-1]) if name.endswith('함') else None)
            if ship:
                dims = [ship.get('length'), ship.get('width'), ship.get('draft')]
                wpns = [ship.get('weapon1'), ship.get('weapon2')]
                for key, value in (
                    ('hull_number', ship.get('hull')), ('ship_class', ship.get('class')),
                    ('displacement', ship.get('disp')), ('propulsion', ship.get('prop')), ('crew', ship.get('crew')),
                    ('dimensions', ' × '.join(d for d in dims if d and d != 'None')),
                    ('weapons', ' · '.join(w for w in wpns if w and w != 'None')),
                ):
                    if value and not t.get(key):
                        t[key] = value
        return t

    def get_targets(self) -> list[dict]:
        if not self._db_client:
            return []
        try:
            raw = self._db_client.get_all_targets() or []
            self._last_targets = [self._enrich_target(dict(t)) for t in raw]
            self._last_db_poll = time.time()
            return self._last_targets
        except Exception as e:
            log.error('ATHENA v4 DB 표적 조회 오류: %s', e)
            return self._last_targets

    # ── 해양 기상 / 환경 ──
    def get_environment(self, lat: float | None = None, lon: float | None = None, refresh: bool = False) -> dict:
        if not self._environment:
            return {'observed': datetime.now().isoformat(timespec='seconds'), 'source': 'unavailable', 'points': []}
        try:
            if lat is not None and lon is not None:
                return self._environment.get(lat, lon, refresh)

            points = [{**p, 'kind': 'watch'} for p in self._environment.WATCH_POINTS]
            own = next((t for t in self._last_targets if str(t.get('id', '')).startswith('own_ship')), None)
            if own and own.get('latitude') and own.get('longitude'):
                points.insert(0, {
                    'id': 'own_ship', 'name': '자함 위치',
                    'lat': float(own['latitude']), 'lon': float(own['longitude']),
                    'kind': 'own',
                })
            return {
                'observed': datetime.now().isoformat(timespec='seconds'),
                'source': 'Open-Meteo (ATHENA v4 직접 연동)',
                'points': [{**p, 'env': self._environment.get(p['lat'], p['lon'], refresh)} for p in points],
            }
        except Exception as e:
            log.error('ATHENA v4 환경 데이터 조회 오류: %s', e)
            return {'observed': datetime.now().isoformat(timespec='seconds'), 'source': 'error', 'points': []}

    # ── 작전 명령 ──
    def get_orders(self, incident_id: str | None = None, active: bool = False, days: int = 7) -> dict:
        if not self._orders:
            return {'orders': []}
        try:
            ords = self._orders.list_orders(incident_id=incident_id, active_only=active, days=days)
            return {'orders': ords or []}
        except Exception as e:
            log.error('ATHENA v4 명령 목록 조회 오류: %s', e)
            return {'orders': []}

    # ── 사건 / 상황 ──
    def get_incidents(self, closed_days: int = 30) -> dict:
        if not self._incidents:
            return {'incidents': []}
        try:
            # 방안·요약이 비어 있으면 비어 있는 그대로 보낸다 (타임라인 문구로 지휘관 의도를 지어내지 않는다)
            incs = self._incidents.list_incidents(closed_days=closed_days) or []
            return {'incidents': incs}
        except Exception as e:
            log.error('ATHENA v4 사건 목록 조회 오류: %s', e)
            return {'incidents': []}

    # ── VTC 채널 / 채팅 ──
    def get_channels(self) -> dict:
        # ATHENA DB 에 있는 방만 보낸다 (가상의 기본 통신망·참여 인원을 만들지 않는다)
        results: list[dict] = []
        if self._db_client:
            try:
                rooms = self._db_client.list_vtc_rooms_db() or []
                for r in rooms:
                    rid = str(r.get('id', ''))
                    if not any(c['id'] == rid for c in results):
                        results.append({
                            'id': rid,
                            'name': str(r.get('name', '')),
                            'status': str(r.get('status') or ''),
                            'participant_count': r.get('participant_count'),
                            'created_at': str(r.get('created_at', '')),
                        })
            except Exception as e:
                log.error('ATHENA v4 VTC 방 목록 조회 오류: %s', e)
        return {'rooms': results}

    def get_channel_history(self, room_id: str) -> dict:
        if not self._db_client:
            return {'history': []}
        try:
            history = self._db_client.get_vtc_chat_history(room_id) or []
            return {'history': history}
        except Exception as e:
            log.error('ATHENA v4 VTC 채팅 이력 조회 오류 (%s): %s', room_id, e)
            return {'history': []}

    # ── 지도 타일 직접 서빙 (MBTiles) ──
    def get_tile(self, source: str, z: int, x: int, y: int) -> tuple[bytes | None, str]:
        """source: 'vector' | 'sat'. 반환: (타일 바이너리, media_type). 없으면 (None, '')"""
        fn = 'satellite.mbtiles' if source == 'sat' else 'asia.mbtiles'
        mb_path = self.map_dir / fn
        if not mb_path.is_file():
            return None, ''

        key = str(mb_path.resolve())
        conn = self._tile_dbs.get(key)
        if not conn:
            try:
                conn = sqlite3.connect(f'file:{key}?mode=ro', uri=True, check_same_thread=False)
                self._tile_dbs[key] = conn
            except Exception as e:
                log.error('MBTiles 파일 연결 실패 (%s): %s', key, e)
                return None, ''

        # Leaflet XYZ -> MBTiles TMS: y_tms = 2^z - 1 - y
        y_db = (2 ** z - 1 - y)
        try:
            cur = conn.execute(
                'SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?',
                (z, x, y_db),
            )
            row = cur.fetchone()
            if not row or not row[0]:
                return None, ''
            media = 'image/jpeg' if source == 'sat' else 'application/x-protobuf'
            return bytes(row[0]), media
        except Exception as e:
            log.error('MBTiles 타일 쿼리 오류 (%s, %d/%d/%d): %s', source, z, x, y, e)
            return None, ''
