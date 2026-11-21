"""드론 정찰 시뮬레이터 (시연용).

실제 기체 연동이 없으므로 게이트웨이가 드론 비행과 탐지를 흉내 낸다.
- 단말이 찍은 경로를 일정 속도로 따라 날고, 위치는 메모리에만 두고 단말에 보낸다 (DB 에 저장하지 않음).
- 출격할 때 경로 양옆에 가상 적을 숨겨 두고, 센서 반경 안에 들어오면 출격시킨 사람 이름으로 접촉 보고를 올린다.
  접촉 보고로 올리므로 지도 표시·알림 팝업·위협표적 현황·예상 이동 지점이 기존 흐름 그대로 동작한다.
- 가상 적의 정답 위치는 단말에 보내지 않는다 (발견해야 보인다).
"""
import math
import random
import time
import uuid
from dataclasses import dataclass, field

SPEED_MPS = 25.0      # 약 90km/h — 소형 정찰 드론 순항 속도 가정
ALT_M = 150
SENSOR_M = 400.0      # 탐지 반경 (경로 양옆 숨김 폭과 같게 — 숨긴 적을 거의 다 찾는다)
CORRIDOR_M = 400.0    # 가상 적을 숨기는 경로 양옆 폭
ENEMY_COUNT = (3, 6)
KEEP_DONE_S = 300     # 임무가 끝난 드론을 지도에 남겨 두는 시간
TRAIL_STEP_M = 30     # 비행 궤적 점 간격
MAX_ROUTE_POINTS = 50
MAX_ROUTE_M = 50_000
MAX_ACTIVE = 4        # 동시에 나는 드론 수 (시연 부하 제한)
M_PER_DEG_LAT = 110_540.0
M_PER_DEG_LON = 111_320.0

# (이름, 지상 부호, 인원 범위) — 가상 데이터
ENEMY_KINDS = [
    ('적 소총분대', 'inf', (6, 10)),
    ('적 수색조', 'rec', (3, 5)),
    ('적 박격포반', 'mor', (4, 6)),
    ('적 차량', 'truck', (2, 4)),
    ('적 대전차조', 'at', (2, 4)),
]


class UavError(ValueError):
    pass


def offset(lon: float, lat: float, east_m: float, north_m: float) -> list[float]:
    """동·북 m 만큼 옮긴 좌표 (수 km 범위라 평면 근사로 충분)."""
    return [lon + east_m / (M_PER_DEG_LON * math.cos(math.radians(lat))), lat + north_m / M_PER_DEG_LAT]


def _enu(a: list[float], b: list[float]) -> tuple[float, float]:
    """a 에서 본 b 의 [동, 북] m."""
    return ((b[0] - a[0]) * M_PER_DEG_LON * math.cos(math.radians(a[1])), (b[1] - a[1]) * M_PER_DEG_LAT)


def _dist(a: list[float], b: list[float]) -> float:
    return math.hypot(*_enu(a, b))


def _heading(a: list[float], b: list[float]) -> int:
    e, n = _enu(a, b)
    return round(math.degrees(math.atan2(e, n))) % 360


@dataclass
class Enemy:
    lon: float
    lat: float
    name: str
    symbol: str
    count: int
    heading: int        # 8방위 (접촉 보고 양식과 같게)
    speed_kmh: float    # 0 이면 정지
    found: bool = False


@dataclass
class Sortie:
    id: str
    callsign: str
    user_id: str
    unit_id: str
    route: list[list[float]]
    legs: list[float]   # 구간 길이 m
    total_m: float
    speed: float
    started: float
    last: float
    flown_m: float = 0.0
    state: str = 'flying'   # flying · done
    ended: float | None = None
    trail: list[list[float]] = field(default_factory=list)
    enemies: list[Enemy] = field(default_factory=list)
    detected: int = 0

    def where(self) -> tuple[list[float], int]:
        """지금 위치와 진행 방위."""
        d = self.flown_m
        for i, leg in enumerate(self.legs):
            a, b = self.route[i], self.route[i + 1]
            if d <= leg or i == len(self.legs) - 1:
                f = 1.0 if leg == 0 else min(1.0, d / leg)
                return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], _heading(a, b)
            d -= leg
        return self.route[-1], 0


class UavSim:
    def __init__(self, store, rng: random.Random | None = None):
        self.store = store
        self.rng = rng or random.Random()
        self.sorties: dict[str, Sortie] = {}
        self.version = 0
        self._seq = 0

    @property
    def active(self) -> bool:
        return bool(self.sorties)

    def launch(self, user: dict, route, now: float | None = None) -> dict:
        now = time.time() if now is None else now
        pts = self._route(route)
        if sum(s.state == 'flying' for s in self.sorties.values()) >= MAX_ACTIVE:
            raise UavError(f'동시에 {MAX_ACTIVE}대까지 띄울 수 있습니다')
        legs = [_dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1)]
        total = sum(legs)
        if total < 50:
            raise UavError('경로가 너무 짧습니다')
        if total > MAX_ROUTE_M:
            raise UavError(f'경로는 {MAX_ROUTE_M // 1000}km 이내여야 합니다')
        self._seq += 1
        s = Sortie(id=f'uav-{uuid.uuid4().hex[:8]}', callsign=f'UAV-{self._seq:02d}', user_id=user['id'],
                   unit_id=user['unit_id'], route=pts, legs=legs, total_m=total, speed=SPEED_MPS,
                   started=now, last=now, trail=[pts[0]])
        s.enemies = self._hide_enemies(s)
        self.sorties[s.id] = s
        self.version += 1
        return self._public(s)

    def stop(self, user: dict, sid: str, now: float | None = None) -> bool:
        s = self.sorties.get(sid)
        if not s:
            return False
        if s.user_id != user['id'] and not self.store.can_command(user, s.unit_id):
            raise PermissionError('출격시킨 사람이나 지휘자만 중지할 수 있습니다')
        if s.state == 'flying':
            s.state, s.ended = 'done', time.time() if now is None else now
            self.version += 1
        return True

    def tick(self, now: float | None = None) -> list[dict]:
        """시간을 진행한다. 새로 올린 접촉 보고 객체들을 돌려준다 (호출 측이 단말·멀티캐스트에 알린다)."""
        now = time.time() if now is None else now
        created: list[dict] = []
        for sid, s in list(self.sorties.items()):
            if s.state == 'done':
                if now - (s.ended or now) > KEEP_DONE_S:
                    del self.sorties[sid]
                    self.version += 1
                continue
            dt = max(0.0, now - s.last)
            s.last = now
            self._move_enemies(s, dt)
            # 긴 간격에도 센서가 지나간 길을 빠뜨리지 않게 센서 반경보다 잘게 나눠 진행한다
            target = min(s.total_m, s.flown_m + s.speed * dt)
            while True:
                s.flown_m = min(target, s.flown_m + SENSOR_M)
                pos, _ = s.where()
                if _dist(s.trail[-1], pos) >= TRAIL_STEP_M:
                    s.trail.append(pos)
                created += self._detect(s, pos)
                if s.flown_m >= target:
                    break
            if s.flown_m >= s.total_m:
                s.state, s.ended = 'done', now
                s.trail.append(s.route[-1])
            self.version += 1
        return created

    def view(self) -> list[dict]:
        return [self._public(s) for s in self.sorties.values()]

    # ── 내부 ──
    def _route(self, route) -> list[list[float]]:
        if not isinstance(route, list) or not 2 <= len(route) <= MAX_ROUTE_POINTS:
            raise UavError(f'경유점은 2~{MAX_ROUTE_POINTS}개여야 합니다')
        pts = []
        for p in route:
            try:
                lon, lat = float(p[0]), float(p[1])
            except (TypeError, ValueError, IndexError) as e:
                raise UavError('경유점 좌표가 잘못되었습니다') from e
            if not (-180 <= lon <= 180 and -85 <= lat <= 85):
                raise UavError('경유점 좌표가 범위를 벗어났습니다')
            pts.append([round(lon, 6), round(lat, 6)])
        return pts

    def _hide_enemies(self, s: Sortie) -> list[Enemy]:
        out = []
        for _ in range(self.rng.randint(*ENEMY_COUNT)):
            # 출발 직후는 비워 둔다 (띄우자마자 발견되면 시연이 싱겁다)
            s.flown_m = self.rng.uniform(0.15, 1.0) * s.total_m
            pos, hdg = s.where()
            side = self.rng.uniform(-CORRIDOR_M, CORRIDOR_M)
            r = math.radians(hdg + 90)
            lon, lat = offset(pos[0], pos[1], side * math.sin(r), side * math.cos(r))
            name, symbol, (lo, hi) = self.rng.choice(ENEMY_KINDS)
            moving = self.rng.random() < 0.5
            out.append(Enemy(lon=lon, lat=lat, name=name, symbol=symbol, count=self.rng.randint(lo, hi),
                             heading=self.rng.randrange(8) * 45, speed_kmh=self.rng.uniform(3, 8) if moving else 0.0))
        s.flown_m = 0.0
        return out

    def _move_enemies(self, s: Sortie, dt: float) -> None:
        for e in s.enemies:
            if e.speed_kmh > 0 and not e.found:
                m = e.speed_kmh / 3.6 * dt
                r = math.radians(e.heading)
                e.lon, e.lat = offset(e.lon, e.lat, m * math.sin(r), m * math.cos(r))

    def _detect(self, s: Sortie, pos: list[float]) -> list[dict]:
        out = []
        for i, e in enumerate(s.enemies):
            if e.found or _dist(pos, [e.lon, e.lat]) > SENSOR_M:
                continue
            e.found = True
            s.detected += 1
            user = self.store.get_user(s.user_id)
            if not user:
                continue
            moving = e.speed_kmh > 0
            data = {
                'geom': {'type': 'Point', 'coordinates': [round(e.lon, 6), round(e.lat, 6)]},
                'label': e.name, 'affiliation': 'enemy', 'symbol': e.symbol, 'count': e.count,
                'activity': '이동' if moving else '정지',
                'note': f'{s.callsign} 정찰 중 자동 탐지 (시뮬레이션)',
                'observed_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'uav': s.id,
                **({'heading': e.heading, 'speed': round(e.speed_kmh, 1), 'speed_unit': 'kmh'} if moving else {}),
            }
            obj, _ = self.store.put_object(user, f'{s.id}-{i}', 'contact', data, 'all')
            out.append(obj)
        return out

    def _public(self, s: Sortie) -> dict:
        pos, hdg = s.where()
        return {
            'id': s.id, 'callsign': s.callsign, 'user_id': s.user_id, 'state': s.state,
            'route': s.route, 'trail': s.trail[-400:] + ([pos] if s.trail[-1] != pos else []),
            'pos': pos, 'heading': hdg, 'alt': ALT_M, 'speed': s.speed if s.state == 'flying' else 0,
            'progress': round(s.flown_m / s.total_m, 3) if s.total_m else 1,
            'remain_s': round((s.total_m - s.flown_m) / s.speed) if s.state == 'flying' else 0,
            'sensor_m': SENSOR_M, 'detected': s.detected, 'started': s.started,
        }
