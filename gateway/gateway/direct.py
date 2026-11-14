"""ATHENA v4 직접 연동 프로바이더 (Fallback & Direct Integration).

ATHENA v4 본체(포트 5001) 프로세스가 실행되어 있지 않더라도,
D:\\개발\\athena_v4 의 실제 데이터(MySQL DB, MBTiles 타일, 기상 관측 등)를
직접 읽어 모바일 게이트웨이에 실시간으로 공급한다.
"""
import asyncio
import logging
import math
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

    # ── 표적 조회 및 전술 시뮬레이션 ──
    def _enrich_target(self, t: dict) -> dict:
        """표적 레코드에 제원, 무장, NLL 거리, 위협도, 추천 ROE 등 상세 정보 주입."""
        name = str(t.get('name') or '')
        status = str(t.get('status') or 'unidentified')
        tp = str(t.get('type') or 'ship')

        try:
            lat = float(t.get('latitude') or 0.0)
            lon = float(t.get('longitude') or 0.0)
        except (ValueError, TypeError):
            lat, lon = 0.0, 0.0

        # 1. NLL 거리 및 이남 여부
        nll_dist = 0.0
        is_south = False
        if lat != 0.0 and lon != 0.0:
            try:
                from core.nll_engine import min_nll_dist_km, is_south_of_nll
                nll_dist = round(min_nll_dist_km(lat, lon), 1)
                is_south = is_south_of_nll(lat, lon)
            except Exception:
                pass
        t['nll_dist_km'] = nll_dist
        t['is_south'] = is_south

        # 2. 제원 및 무장 매핑
        ship = self._ships_db.get(name)
        if not ship:
            # 이름 앞/뒤 일치 검색 (예: '김좌진함' -> '김좌진')
            for sname, sinfo in self._ships_db.items():
                if sname in name or name in sname:
                    ship = sinfo
                    break

        if ship:
            t['hull_number'] = ship.get('hull') or t.get('hull_number') or ''
            t['ship_class'] = ship.get('class') or ''
            t['displacement'] = ship.get('disp') or ''
            dims = [ship.get('length'), ship.get('width'), ship.get('draft')]
            t['dimensions'] = ' × '.join([d for d in dims if d and d != 'None'])
            t['propulsion'] = ship.get('prop') or ''
            t['crew'] = ship.get('crew') or ''
            wpns = [ship.get('weapon1'), ship.get('weapon2')]
            t['weapons'] = ' · '.join([w for w in wpns if w and w != 'None'])
            t['sensors'] = '대함/대공 탐색 레이더, 소나 체계'
        else:
            # 적 / 미식별 표적 전술 기본값
            if status == 'enemy':
                if tp == 'submarine':
                    t['ship_class'] = '상어급 잠수함'
                    t['displacement'] = '370t'
                    t['dimensions'] = '34m × 3.8m × 3.2m'
                    t['propulsion'] = '디젤-전기'
                    t['crew'] = '15명'
                    t['weapons'] = '533mm 어뢰발사관 2문 (러시아제 어뢰 탑재)'
                    t['sensors'] = '선체 부착 수동 소나'
                elif tp == 'aircraft':
                    t['ship_class'] = '전술 전투기 (MiG-29)'
                    t['dimensions'] = '17.3m × 11.4m'
                    t['propulsion'] = '터보팬 엔진 2기'
                    t['weapons'] = 'R-27/R-73 공대공 유도탄, 30mm 기관포'
                    t['sensors'] = 'N019 도플러 레이더, IRST'
                else:
                    t['ship_class'] = '경비정/고속함 (초도급)'
                    t['displacement'] = '180t'
                    t['dimensions'] = '38.5m × 6.2m × 1.8m'
                    t['propulsion'] = '디젤 엔진'
                    t['crew'] = '25명'
                    t['weapons'] = '85mm 전방함포, 37mm 쌍열기관포, 14.5mm 4연장'
                    t['sensors'] = '수상 탐색 레이더'
            elif status == 'friendly':
                t['ship_class'] = t.get('ship_class') or '아군 작전 세력'
                t['weapons'] = t.get('weapons') or '76mm 함포, K-6 중기관총'
                t['sensors'] = '해상 감시 레이더'
            else:
                t['ship_class'] = '미식별 접촉'
                t['weapons'] = '확인 불가 (식별 요망)'
                t['sensors'] = '미상'

        # 3. 위협 점수 및 교전수칙(ROE)
        if status == 'enemy':
            if is_south:
                t['threat_score'] = 95
                t['roe'] = 'ROE-3 (경고사격 / 격파사격)'
                t['action_plan'] = '대기 전력 긴급 출격 및 차단 기동 후 경고사격'
            elif nll_dist <= 5.0:
                t['threat_score'] = 85
                t['roe'] = 'ROE-2 (경고통신 / 차단기동)'
                t['action_plan'] = '경고통신 실시 및 NLL 남하 차단선 형성'
            else:
                t['threat_score'] = 75
                t['roe'] = 'ROE-1 (지속 감시)'
                t['action_plan'] = '전자전 및 레이더 감시 유지'
        elif status == 'danger':
            t['threat_score'] = 70
            t['roe'] = 'ROE-2 (주의 / 접근 차단)'
            t['action_plan'] = '식별 전력 급파 및 침로 감시'
        elif status == 'unidentified':
            t['threat_score'] = 50
            t['roe'] = 'ROE-1 (식별 요청)'
            t['action_plan'] = '통신 확인 및 근접 식별 기동'
        else:
            t['threat_score'] = 0
            t['roe'] = '통상 작전'
            t['action_plan'] = '작전 지침 준수'

        return t

    def get_targets(self) -> list[dict]:
        if not self._db_client:
            return []
        try:
            raw = self._db_client.get_all_targets() or []
            enriched = [self._enrich_target(t) for t in raw]
            self._last_targets = enriched
            self._last_db_poll = time.time()
            return enriched
        except Exception as e:
            log.error('ATHENA v4 DB 표적 조회 오류: %s', e)
            return self._last_targets

    def step_targets_motion(self, dt: float) -> list[dict]:
        """표적들의 침로/속력에 따라 위치를 전술 계산(Dead Reckoning)하여 실시간 이동."""
        if not self._last_targets:
            return []

        R = 6371.0088  # 지구 반경 (km)
        now_iso = datetime.now().isoformat(timespec='seconds')

        for t in self._last_targets:
            spd_kts = float(t.get('speed') or 0.0)
            hdg_deg = float(t.get('heading') or 0.0)
            if spd_kts <= 0.05:
                continue

            lat = float(t.get('latitude') or 0.0)
            lon = float(t.get('longitude') or 0.0)
            if lat == 0.0 or lon == 0.0:
                continue

            # kts -> km/s
            dist_km = (spd_kts * 1.852 / 3600.0) * dt
            rad_lat = math.radians(lat)
            rad_hdg = math.radians(hdg_deg)

            d_lat = (dist_km * math.cos(rad_hdg)) / R
            d_lon = (dist_km * math.sin(rad_hdg)) / (R * math.cos(rad_lat))

            t['latitude'] = round(lat + math.degrees(d_lat), 6)
            t['longitude'] = round(lon + math.degrees(d_lon), 6)
            t['last_update'] = now_iso

        return self._last_targets

    def upsert_target(self, target: dict) -> bool:
        """표적 생성 및 위치 갱신 (모바일 스마트폰 GPS 육상 표적 등)."""
        enriched = self._enrich_target({**target})
        # 1. 로컬 _last_targets 캐시 반영
        found = False
        tid = target.get('id')
        for i, t in enumerate(self._last_targets):
            if t.get('id') == tid:
                self._last_targets[i] = {**t, **enriched}
                found = True
                break
        if not found:
            self._last_targets.append(enriched)

        # 2. ATHENA v4 DB (MySQL) 직접 기록
        if not self._db_client or not _is_mysql_live():
            return True
        try:
            return bool(self._db_client.upsert_target(enriched))
        except Exception as e:
            log.error('ATHENA v4 DB 표적 upsert 오류 (%s): %s', tid, e)
            return False

    def delete_target(self, target_id: str) -> bool:
        """표적 삭제 (격파/오식별 제거)."""
        self._last_targets = [t for t in self._last_targets if t.get('id') != target_id]
        if not self._db_client or not _is_mysql_live():
            return True
        try:
            return bool(self._db_client.delete_target_by_id(target_id))
        except Exception as e:
            log.error('ATHENA v4 DB 표적 삭제 오류 (%s): %s', target_id, e)
            return False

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
            incs = self._incidents.list_incidents(closed_days=closed_days) or []
            # summary 나 plan 이 비어있으면 타임라인에서 주요 교리 판단/킬체인 권고를 추출하여 채워준다
            for inc in incs:
                tl = inc.get('timeline') or []
                if not inc.get('plan'):
                    # 킬체인 또는 최근 이벤트 텍스트 추출
                    kc_event = next((e for e in reversed(tl) if '교리 판단' in e.get('text', '') or '권고' in e.get('text', '')), None)
                    if kc_event:
                        inc['plan'] = kc_event['text']
                    elif tl:
                        inc['plan'] = tl[-1].get('text', '')
                if not inc.get('summary'):
                    first_ev = tl[0] if tl else {}
                    inc['summary'] = f"{inc.get('title', '작전 임무')} — {first_ev.get('text', '진행 중')}"
            return {'incidents': incs}
        except Exception as e:
            log.error('ATHENA v4 사건 목록 조회 오류: %s', e)
            return {'incidents': []}

    # ── VTC 채널 / 채팅 ──
    def get_channels(self) -> dict:
        default_channels = [
            {'id': 'ch1', 'name': '지휘·통제망 (Command Net)', 'status': 'live', 'participant_count': 3, 'created_at': ''},
            {'id': 'ch2', 'name': '전술·작전망 (Tactical Net)', 'status': 'live', 'participant_count': 5, 'created_at': ''},
            {'id': 'ch3', 'name': '화력·지원망 (Fire Support Net)', 'status': 'idle', 'participant_count': 2, 'created_at': ''},
            {'id': 'ch4', 'name': '비상·구호망 (Emergency / Guard)', 'status': 'active', 'participant_count': 8, 'created_at': ''},
        ]
        results = list(default_channels)
        if self._db_client:
            try:
                rooms = self._db_client.list_vtc_rooms_db() or []
                for r in rooms:
                    rid = str(r.get('id', ''))
                    if not any(c['id'] == rid for c in results):
                        results.append({
                            'id': rid,
                            'name': str(r.get('name', '')),
                            'status': 'active',
                            'participant_count': 0,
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
