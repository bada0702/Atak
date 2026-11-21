"""드론 정찰 시뮬레이터 (시연용).

실제 기체 연동이 없으므로 게이트웨이가 드론 비행을 흉내 낸다.
- 단말이 찍은 경로를 일정 속도로 따라 날고, 위치는 메모리에만 두고 단말에 보낸다 (DB 에 저장하지 않음).
- 가짜 표적은 만들지 않는다. 센서 반경 안에 들어온 '이미 있는' 적·미식별 표적만 탐지한다.
  · 팀 접촉 보고: 관측 시각을 갱신하고 'UAV 확인' 기록(uav_seen)을 남긴다 → 단말 화면이 바로 바뀐다.
  · ATHENA 표적: 모바일에서 고칠 수 없으므로 임무 결과에만 남긴다.
- 출격하면 정찰 임무를 '수행 중' 으로 등록하고, 끝나면 결과 보고(탐지 목록)까지 기록한다. 임무는 기록으로 남는다.
"""
import math
import time
import uuid
from dataclasses import dataclass, field
from typing import Callable

SPEED_MPS = 70 / 3.6  # 70km/h (약 19.4m/s) — 소형 정찰 드론 최대 속도
ALT_M = 150
SENSOR_M = 400.0      # 탐지 반경
KEEP_DONE_S = 300     # 임무가 끝난 드론을 지도에 남겨 두는 시간 (결과 확인용)
TRAIL_STEP_M = 30     # 비행 궤적 점 간격
MAX_ROUTE_POINTS = 50
MAX_ROUTE_M = 50_000
MAX_ACTIVE = 4        # 동시에 나는 드론 수 (시연 부하 제한)
HOSTILE = ('enemy', 'unidentified', 'danger')  # 탐지 대상 (아군·중립 제외)
M_PER_DEG_LAT = 110_540.0
M_PER_DEG_LON = 111_320.0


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
    seen: set[str] = field(default_factory=set)       # 이번 출격에서 탐지한 표적 id (한 번만 센다)
    found: list[str] = field(default_factory=list)    # 결과 보고용 'TN 이름'
    task_id: str | None = None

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
    def __init__(self, store, targets: Callable[[], list[dict]] = lambda: []):
        """targets: 지금의 ATHENA 표적 목록을 돌려주는 함수."""
        self.store = store
        self.targets = targets
        self.sorties: dict[str, Sortie] = {}
        self.version = 0
        self._seq = 0

    @property
    def active(self) -> bool:
        return bool(self.sorties)

    def launch(self, user: dict, route, now: float | None = None, target_id: str | None = None) -> dict:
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
        s.task_id = self._open_task(user, s, target_id)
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
            self._finish(s, time.time() if now is None else now, completed=False)
        return True

    def tick(self, now: float | None = None) -> list[dict]:
        """시간을 진행한다. 바뀐 객체(확인한 접촉 보고·임무)를 돌려준다 (호출 측이 단말·멀티캐스트에 알린다)."""
        now = time.time() if now is None else now
        changed: list[dict] = []
        for sid, s in list(self.sorties.items()):
            if s.state == 'done':
                if now - (s.ended or now) > KEEP_DONE_S:
                    del self.sorties[sid]
                    self.version += 1
                continue
            dt = max(0.0, now - s.last)
            s.last = now
            # 긴 간격에도 센서가 지나간 길을 빠뜨리지 않게 센서 반경보다 잘게 나눠 진행한다
            target = min(s.total_m, s.flown_m + s.speed * dt)
            while True:
                s.flown_m = min(target, s.flown_m + SENSOR_M)
                pos, _ = s.where()
                if _dist(s.trail[-1], pos) >= TRAIL_STEP_M:
                    s.trail.append(pos)
                changed += self._detect(s, pos)
                if s.flown_m >= target:
                    break
            if s.flown_m >= s.total_m:
                s.trail.append(s.route[-1])
                changed += self._finish(s, now, completed=True)
            self.version += 1
        return changed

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

    def _detect(self, s: Sortie, pos: list[float]) -> list[dict]:
        """센서 반경 안의 기존 적·미식별 표적 (접촉 보고 + ATHENA). 한 출격에서 같은 표적은 한 번만."""
        out = []
        for o in self.store.live_objects('contact'):
            d = o['data']
            g = d.get('geom') or {}
            if o['id'] in s.seen or g.get('type') != 'Point' or d.get('affiliation', 'unidentified') not in HOSTILE:
                continue
            if _dist(pos, g['coordinates']) > SENSOR_M:
                continue
            s.seen.add(o['id'])
            s.found.append(f"{d.get('tn', '')} {d.get('label') or '접촉'}".strip())
            out.append(self.store.system_mark_seen(o['id'], s.callsign))
        for t in self.targets():
            tid = f"athena:{t.get('id')}"
            if tid in s.seen or t.get('status') not in HOSTILE:
                continue
            try:
                at = [float(t['longitude']), float(t['latitude'])]
            except (KeyError, TypeError, ValueError):
                continue
            if _dist(pos, at) > SENSOR_M:
                continue
            s.seen.add(tid)
            s.found.append(f"{t.get('tn') or t.get('id')} {t.get('name') or 'ATHENA 표적'}".strip())
        return out

    def _open_task(self, user: dict, s: Sortie, target_id: str | None) -> str | None:
        """정찰 임무 등록 → 바로 '수행 중' (드론이 스스로 수행하므로 검토·승인 단계를 거치지 않는다)."""
        tid = f'{s.id}-task'
        data = {'title': f'{s.callsign} 드론 정찰', 'mtype': 'recon', 'priority': 'routine', 'uav': True,
                'purpose': f'드론 경로 정찰 {s.total_m / 1000:.1f}km (시뮬레이션)',
                'assignee_unit': s.unit_id, 'assignee_name': s.callsign,
                **({'target_id': str(target_id)[:64]} if target_id else {})}
        try:
            self.store.put_object(user, tid, 'task', data, 'all')
            self.store.system_task_status(tid, 'active', s.callsign, '출격')
        except Exception:  # 임무 기록에 실패해도 비행은 계속한다
            return None
        return tid

    def _finish(self, s: Sortie, now: float, completed: bool) -> list[dict]:
        """임무 종료: 상태를 바꾸고 정찰 임무에 결과 보고를 남긴다. 바뀐 임무 객체를 돌려준다."""
        s.state, s.ended = 'done', now
        self.version += 1
        if not s.task_id:
            return []
        found = ', '.join(s.found) if s.found else '없음'
        summary = (f"경로 {s.flown_m / 1000:.1f}/{s.total_m / 1000:.1f}km {'완주' if completed else '중지'}. "
                   f'탐지 {len(s.found)}건: {found}')
        try:
            self.store.system_task_status(s.task_id, 'done', s.callsign, '정찰 완료' if completed else '정찰 중지')
            return [self.store.system_task_status(s.task_id, 'reported', s.callsign, f'탐지 {len(s.found)}건',
                                                  {'outcome': 'success' if completed else 'partial', 'summary': summary[:600]})]
        except Exception:
            return []

    def _public(self, s: Sortie) -> dict:
        pos, hdg = s.where()
        return {
            'id': s.id, 'callsign': s.callsign, 'user_id': s.user_id, 'state': s.state,
            'route': s.route, 'trail': s.trail[-400:] + ([pos] if s.trail[-1] != pos else []),
            'pos': pos, 'heading': hdg, 'alt': ALT_M, 'speed': s.speed if s.state == 'flying' else 0,
            'progress': round(s.flown_m / s.total_m, 3) if s.total_m else 1,
            'remain_s': round((s.total_m - s.flown_m) / s.speed) if s.state == 'flying' else 0,
            'sensor_m': SENSOR_M, 'detected': len(s.seen), 'started': s.started, 'task_id': s.task_id,
        }
