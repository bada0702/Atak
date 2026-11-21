"""표적 상태 보관, 작전구역 필터, 변경분 계산.

ATHENA 는 변경이 있으면 약 1초마다 전체 표적 목록을 보낸다. 위성·LTE 단말에는
필요한 필드만, 반올림해서, 바뀐 필드만 보낸다.
"""
import math
from datetime import datetime, timezone

# 단말에 보내는 필드 (표적 식별, 기동, 제원, 무장, NLL 및 전술 조치 상세 포함)
FIELDS = ('id', 'tn', 'name', 'type', 'status', 'latitude', 'longitude', 'altitude',
          'speed', 'heading', 'threat_score', 'source_type', 'symbol', 'last_update',
          'hull_number', 'ship_class', 'displacement', 'dimensions', 'propulsion', 'crew',
          'weapons', 'sensors', 'nll_dist_km', 'is_south', 'roe', 'action_plan', 'echelon')
# 위경도 5자리 ≈ 1 m. 그보다 작은 흔들림은 변경으로 보지 않는다.
ROUNDING = {'latitude': 5, 'longitude': 5, 'altitude': 0, 'speed': 1, 'heading': 0,
            'threat_score': 0, 'nll_dist_km': 1}
NM_M = 1852.0


def slim(target) -> dict | None:
    """단말용 표적. 좌표가 없거나 이상하면 None."""
    if not isinstance(target, dict) or not target.get('id'):
        return None
    try:
        lat, lon = float(target['latitude']), float(target['longitude'])
    except (KeyError, TypeError, ValueError):
        return None
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    out = {}
    for key in FIELDS:
        value = target.get(key)
        if value is None or value == '':
            continue
        if key in ROUNDING:
            try:
                value = round(float(value), ROUNDING[key])
            except (TypeError, ValueError):
                continue
            if ROUNDING[key] == 0:
                value = int(value)
        elif key == 'id':
            value = str(value)
        elif not isinstance(value, (str, int, float, bool)):
            value = str(value)
        out[key] = value
    return out


def distance_nm(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371000.0 * math.asin(min(1.0, math.sqrt(a))) / NM_M


def in_ao(target: dict, ao: dict | None) -> bool:
    if not ao:
        return True
    return distance_nm(ao['lat'], ao['lon'], target['latitude'], target['longitude']) <= ao['radius_nm']


class TargetBook:
    """ATHENA 에서 받은 표적의 현재 상태."""

    def __init__(self):
        self._targets: dict[str, dict] = {}
        # 멀티캐스트로 받은 표적 — 다른 ATHENA · 다른 모바일 게이트웨이 (id → (표적, 받은 시각, 만료 초)).
        # 자기 ATHENA(또는 DB)의 전체 목록 갱신(replace_all)에 지워지지 않게 따로 두고, 소식이 끊기면 prune_peers 로 내린다.
        self._peers: dict[str, tuple[dict, float, float | None]] = {}
        self.version = 0
        # ATHENA 는 등록(최초 탐지) 시각을 주지 않는다. 게이트웨이가 처음 받은 시각을 first_seen 으로 붙인다.
        # 메모리에만 두므로 게이트웨이를 다시 켜면 그 시각부터 다시 센다.
        self._first_seen: dict[str, str] = {}

    def _stamp(self, s: dict) -> dict:
        s['first_seen'] = self._first_seen.setdefault(
            s['id'], datetime.now(timezone.utc).isoformat(timespec='seconds'))
        return s

    def _forget_gone(self) -> None:
        for tid in self._first_seen.keys() - self._targets.keys() - self._peers.keys():
            del self._first_seen[tid]

    def __len__(self):
        return len(self._targets.keys() | self._peers.keys())

    def peer_upsert(self, target, now: float, ttl_s: float | None = None) -> None:
        s = slim(target)
        if not s:
            return
        self._stamp(s)
        prev = self._peers.get(s['id'])
        self._peers[s['id']] = (s, now, ttl_s)
        if not prev or prev[0] != s:
            self.version += 1

    def prune_peers(self, now: float, max_age_s: float) -> None:
        """소식이 끊긴 멀티캐스트 표적을 내린다. 항목에 만료 초가 있으면 그것을, 없으면 max_age_s 를 쓴다."""
        stale = [tid for tid, (_, seen, ttl) in self._peers.items() if now - seen > (ttl or max_age_s)]
        for tid in stale:
            del self._peers[tid]
        self._forget_gone()
        if stale:
            self.version += 1

    def replace_all(self, targets) -> None:
        fresh = {}
        for t in targets or []:
            s = slim(t)
            if s:
                fresh[s['id']] = self._stamp(s)
        if fresh != self._targets:
            # 자기 ATHENA 에서 지워진 표적은 멀티캐스트 칸에 남은 사본도 내린다 (같은 망의 ATHENA 끼리는 동기화돼 있다)
            for tid in self._targets.keys() - fresh.keys():
                self._peers.pop(tid, None)
            self._targets = fresh
            self._forget_gone()
            self.version += 1

    def upsert(self, target) -> None:
        s = slim(target)
        if s:
            self._stamp(s)
        if s and self._targets.get(s['id']) != s:
            self._targets[s['id']] = s
            self.version += 1

    def delete(self, target_id) -> None:
        a = self._targets.pop(str(target_id), None)
        b = self._peers.pop(str(target_id), None)
        self._forget_gone()
        if a is not None or b is not None:
            self.version += 1

    def view(self, ao: dict | None) -> dict[str, dict]:
        merged = {tid: t for tid, (t, _, _) in self._peers.items()}
        merged.update(self._targets)
        return {tid: t for tid, t in merged.items() if in_ao(t, ao)}


# ATHENA 는 표적이 그대로여도 갱신 시각을 매초 바꾼다. 다른 값이 그대로면 시각은 이 간격마다만 보낸다.
TIME_ONLY_RESEND_S = 30


def _seconds_apart(a, b) -> float:
    try:
        return abs((datetime.fromisoformat(str(a)) - datetime.fromisoformat(str(b))).total_seconds())
    except ValueError:
        return float('inf')


def diff(previous: dict[str, dict], current: dict[str, dict]) -> tuple[list[dict], list[str]]:
    """단말이 가진 상태(previous) → 현재 상태. (갱신 목록, 삭제 ID).

    새 표적은 전체를, 기존 표적은 바뀐 필드와 id 만 담는다. 값이 사라진 필드는 None 으로 보내
    단말이 지우게 한다. 갱신 시각만 바뀐 경우는 TIME_ONLY_RESEND_S 가 지났을 때만 보낸다.
    """
    updates = []
    for tid, cur in current.items():
        prev = previous.get(tid)
        if prev is None:
            updates.append(cur)
            continue
        changed = {k: v for k, v in cur.items() if prev.get(k) != v}
        changed.update({k: None for k in prev if k not in cur})
        if set(changed) == {'last_update'} and changed['last_update'] is not None \
                and _seconds_apart(changed['last_update'], prev.get('last_update')) < TIME_ONLY_RESEND_S:
            continue
        if changed:
            updates.append({'id': tid, **changed})
    removed = [tid for tid in previous if tid not in current]
    return updates, removed


def apply(state: dict[str, dict], updates: list[dict], removed: list[str]) -> dict[str, dict]:
    """단말 쪽 적용과 같은 규칙으로, 단말이 지금 가진 상태를 따라 계산한다."""
    nxt = dict(state)
    for u in updates:
        merged = {**nxt.get(u['id'], {}), **u}
        nxt[u['id']] = {k: v for k, v in merged.items() if v is not None}
    for tid in removed:
        nxt.pop(tid, None)
    return nxt
