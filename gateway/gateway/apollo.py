"""APOLLO 드론 연동: apollo 서버(/ws/hud)가 내보내는 드론(폰) 탐지 표적을 ATHENA 표적으로 받는다.

- apollo 의 드론은 인식한 사람마다 진북 기준 방위(bearing_deg)·거리(distance_m)를 준다.
  드론 폰 GPS 에 방위·거리를 더해 위경도를 구한다. GPS 가 없으면 위치를 알 수 없으므로 건너뛴다.
- 모든 인식 대상: 실시간 표적(TargetBook peer, 짧은 TTL) — 안 보이면 지도·HUD 에서 곧 사라진다.
- ENEMY: 처음 잡히면 접촉 보고를 한 번 올리고(알림·위협표적·임무 연결), 이후엔 위치만 CONTACT_EVERY_S 마다 갱신.
- 드론 자체: drones() 로 시뮬레이션 드론과 같은 모양을 돌려줘 지도·HUD 알약에 함께 그린다.
apollo 는 자체 서명 인증서를 쓰므로 인증서 검사는 하지 않는다 (같은 망 안 연동 전제).
"""
import asyncio
import json
import logging
import math
import ssl
import time

import websockets

from .targets import TargetBook

log = logging.getLogger('gateway.apollo')

TARGET_TTL_S = 5.0        # 실시간 표적: 이만큼 소식이 없으면 내린다
DRONE_TTL_S = 30.0        # 드론: 이만큼 소식이 없으면 지도에서 내린다
CONTACT_EVERY_S = 5.0     # 적 접촉 보고 위치 갱신 간격 (DB·단말 부담 제한)
CONTACT_MOVE_M = 5.0      # 이보다 덜 움직였으면 갱신하지 않는다
TRAIL_STEP_M = 3.0
TRAIL_MAX = 300
SENSOR_M = 50.0           # 지도에 그리는 드론 탐지 범위 (폰 카메라 인식 거리 가정)
STATUS = {'ENEMY': 'enemy', 'FRIENDLY': 'friendly', 'UNKNOWN': 'unidentified'}
M_PER_DEG_LAT = 110_540.0
M_PER_DEG_LON = 111_320.0


def _offset(lon: float, lat: float, east_m: float, north_m: float) -> list[float]:
    return [lon + east_m / (M_PER_DEG_LON * math.cos(math.radians(lat))), lat + north_m / M_PER_DEG_LAT]


def _dist(a: list[float], b: list[float]) -> float:
    return math.hypot((b[0] - a[0]) * M_PER_DEG_LON * math.cos(math.radians(a[1])), (b[1] - a[1]) * M_PER_DEG_LAT)


def _num(v) -> float | None:
    return float(v) if isinstance(v, (int, float)) and math.isfinite(v) else None


class ApolloLink:
    def __init__(self, url: str, book: TargetBook, store):
        self.url = url
        self.book = book
        self.store = store
        self.version = 0          # 드론 목록이 바뀌면 올린다 (단말 송신 판단)
        self.connected = False
        self._drones: dict[str, dict] = {}
        self._contacts: dict[str, tuple[float, list[float]]] = {}  # 접촉 보고 id → (마지막 갱신 시각, 위치)

    # ── 연결 ──
    async def run(self, on_change) -> None:
        """apollo 에 HUD 클라이언트로 붙어 state 를 받는다. 끊기면 점점 간격을 늘려 다시 붙는다."""
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        delay = 1.0
        while True:
            try:
                async with websockets.connect(self.url, ssl=ctx if self.url.startswith('wss') else None,
                                              max_size=None, open_timeout=10, ping_interval=20) as ws:
                    self.connected, delay = True, 1.0
                    log.info('apollo 연결: %s', self.url)
                    async for raw in ws:
                        if not isinstance(raw, str) or '"state"' not in raw[:40]:
                            continue  # 드론 영상 등은 쓰지 않는다
                        try:
                            changed = self.ingest(json.loads(raw), time.time())
                        except Exception:
                            log.exception('apollo state 처리 실패')
                            continue
                        on_change(changed)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                if self.connected:
                    log.warning('apollo 연결 끊김: %s', e)
            self.connected = False
            await asyncio.sleep(delay)
            delay = min(30.0, delay * 2)

    # ── 처리 ──
    def ingest(self, msg: dict, now: float) -> list[dict]:
        """apollo state 한 건. 새로 올리거나 옮긴 접촉 보고 객체를 돌려준다."""
        if not isinstance(msg, dict) or msg.get('type') != 'state':
            return []
        changed: list[dict] = []
        for item in msg.get('sources') or []:
            src = item.get('source') or {}
            dev = str(src.get('device_id') or '')[:32]
            gps = src.get('gps')
            if not dev or not src.get('online', True) or not (isinstance(gps, list) and len(gps) >= 2):
                continue
            lat, lon = _num(gps[0]), _num(gps[1])
            if lat is None or lon is None:
                continue
            here = [lon, lat]
            ents = [e for e in item.get('entities') or [] if isinstance(e, dict)]
            self._drone(dev, src, here, ents, now)
            for e in ents:
                brg, dist = _num(e.get('bearing_deg')), _num(e.get('distance_m'))
                if brg is None or dist is None:
                    continue
                r = math.radians(brg)
                at = _offset(lon, lat, dist * math.sin(r), dist * math.cos(r))
                cls = str(e.get('cls') or 'UNKNOWN')
                label = str(e.get('label') or f'{cls}-{e.get("id")}')[:24]
                speed = _num(e.get('speed_mps')) or 0.0
                move = _num(e.get('move_dir_deg'))
                self.book.peer_upsert({
                    'id': f'APL-{dev}-{e.get("id")}', 'tn': label, 'name': f'아폴로 {dev} 탐지',
                    'status': STATUS.get(cls, 'unidentified'), 'type': 'land', 'symbol': 'inf',
                    'latitude': at[1], 'longitude': at[0], 'speed': speed * 1.94384,
                    **({'heading': move} if move is not None and speed >= 0.3 else {}),
                    'source_type': 'apollo', 'last_update': time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(now)),
                }, now, TARGET_TTL_S)
                if cls == 'ENEMY':
                    obj = self._contact(dev, e, label, at, dist, speed, move, now)
                    if obj:
                        changed.append(obj)
        self.book.prune_peers(now, DRONE_TTL_S)
        return changed

    def drones(self, now: float | None = None) -> list[dict]:
        """지도·HUD 용 드론 목록 (시뮬레이션 드론과 같은 모양, kind='apollo')."""
        now = time.time() if now is None else now
        for dev in [d for d, v in self._drones.items() if now - v['seen'] > DRONE_TTL_S]:
            del self._drones[dev]
            self.version += 1
        return [{k: v for k, v in d.items() if k != 'seen'} for d in self._drones.values()]

    def _drone(self, dev: str, src: dict, here: list[float], ents: list[dict], now: float) -> None:
        d = self._drones.get(dev)
        if d is None:
            d = self._drones[dev] = {'id': f'apollo-{dev}', 'callsign': dev, 'kind': 'apollo', 'user_id': '',
                                     'state': 'flying', 'route': [], 'trail': [here], 'progress': 0, 'remain_s': 0,
                                     'sensor_m': SENSOR_M, 'started': now, 'task_id': None}
        elif _dist(d['trail'][-1], here) >= TRAIL_STEP_M:
            d['trail'] = (d['trail'] + [here])[-TRAIL_MAX:]
        heading = _num((src.get('orientation') or {}).get('heading'))
        d.update({'pos': here, 'heading': round(heading) % 360 if heading is not None else 0,
                  'alt': round(_num(src.get('altitude_m')) or 0), 'speed': _num(src.get('speed_mps')) or 0,
                  'detected': sum(1 for e in ents if e.get('cls') == 'ENEMY'), 'seen': now})
        self.version += 1

    def _actor(self) -> dict | None:
        """접촉 보고 작성자: 관리자 계정 (apollo 는 ATHENA 사용자가 아니므로)."""
        return next((u for u in self.store.list_users() if u['role'] == 'admin' and u['active']), None)

    def _contact(self, dev: str, e: dict, label: str, at: list[float], dist: float, speed: float,
                 move: float | None, now: float) -> dict | None:
        oid = f'apollo-{dev}-{e.get("id")}'.replace('_', '-')[:64]
        prev = self._contacts.get(oid)
        if prev and (now - prev[0] < CONTACT_EVERY_S or _dist(prev[1], at) < CONTACT_MOVE_M):
            return None
        actor = self._actor()
        if not actor:
            return None
        moving = speed >= 0.3 and move is not None
        data = {
            'geom': {'type': 'Point', 'coordinates': [round(at[0], 6), round(at[1], 6)]},
            'label': f'아폴로 {label}', 'affiliation': 'enemy', 'symbol': 'inf', 'count': 1,
            'activity': '이동' if moving else '정지', 'apollo': dev,
            'note': f'아폴로 {dev} 탐지 · 거리 {dist:.0f}m ({e.get("distance_method") or "-"})'
                    f'{f" · 위협 {e.get("threat")}" if e.get("threat") else ""}',
            'observed_at': time.strftime('%Y-%m-%dT%H:%M:%S+00:00', time.gmtime(now)),
            **({'heading': (round(move / 45) % 8) * 45, 'speed': round(speed * 3.6, 1), 'speed_unit': 'kmh'} if moving else {}),
        }
        cur = self.store.get_object(oid)
        if cur and not cur['deleted'] and cur['data'].get('geom'):
            # 재관측처럼 이전 위치를 지나온 경로로 남긴다 (사람이 고친 인원·메모는 유지)
            old = cur['data']
            track = (list(old.get('track') or []) + [{'lon': old['geom']['coordinates'][0], 'lat': old['geom']['coordinates'][1],
                                                     'at': str(old.get('observed_at') or '')}])[-50:]
            data = {**old, **{k: v for k, v in data.items() if k not in ('label', 'count', 'note')}, 'track': track}
            if not moving:
                for k in ('heading', 'speed', 'speed_unit'):
                    data.pop(k, None)
        elif cur and cur['deleted']:
            return None  # 사람이 지운 표적은 되살리지 않는다
        try:
            obj, changed = self.store.put_object(actor, oid, 'contact', data, 'all')
        except Exception:
            log.exception('apollo 접촉 보고 실패')
            return None
        self._contacts[oid] = (now, at)
        return obj if changed else None
