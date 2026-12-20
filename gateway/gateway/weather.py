"""기상 정보 (Open-Meteo). ATHENA 를 거치지 않고 게이트웨이가 직접 받는다.

- 바다(파고·주기·수온)는 marine API, 대기(바람·기온·습도·시정)는 forecast API 에서 받는다.
- 단말 위치가 그대로 밖으로 나가지 않도록 좌표를 0.01°(약 1km) 단위로 뭉개서 보낸다.
- 인터넷이 필요하다. 폐쇄망에서는 live=False 와 오류 문구를 돌려준다.
- 외부 호출은 MOBILE_ALLOW_EXTERNAL_APIS=1 로 허용한 경우에만 한다 (기본 꺼짐 — 위치 유출 방지/OPSEC).
- 응답 모양은 ATHENA /api/v1/environment 의 env 와 같게 맞춰 단말·AI 참모를 그대로 쓴다.
"""
import asyncio
import time

import httpx

FORECAST_URL = 'https://api.open-meteo.com/v1/forecast'
MARINE_URL = 'https://marine-api.open-meteo.com/v1/marine'
FORECAST_HOURS = 48
TIMEOUT_S = 8.0
CACHE_TTL_S = 600.0
KN_PER_MS = 1.943844
CARDINALS = ('N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW')
# 더글러스 해상 상태 (유의파고 m 의 상한)
SEA_STATE_MAX_HS = (0.0, 0.1, 0.5, 1.25, 2.5, 4.0, 6.0, 9.0)


def coarse(lat: float, lon: float) -> tuple[float, float]:
    return round(lat, 2), round(lon, 2)


def sea_state(hs: float | None) -> int | None:
    if hs is None:
        return None
    for state, top in enumerate(SEA_STATE_MAX_HS):
        if hs <= top:
            return state
    return 8


def _iso(t: str | None) -> str | None:
    # Open-Meteo 는 timezone=GMT 일 때 '2026-11-16T12:15' 처럼 시간대 없이 준다
    return f'{t}:00+00:00' if t else None


def _r(v, digits=1):
    return None if v is None else round(float(v), digits)


def _impacts(hs, wind_kts, vis_km) -> list[dict]:
    """운용 영향 문구. 기준값은 소형 함정 기준의 대략적인 값이다."""
    out = []
    if hs is not None and hs >= 3:
        out.append({'level': 'high', 'text': f'파고 {hs:.1f}m — 소형정 운항 제한'})
    elif hs is not None and hs >= 2:
        out.append({'level': 'mid', 'text': f'파고 {hs:.1f}m — 소형정 운항 주의'})
    if wind_kts is not None and wind_kts >= 34:
        out.append({'level': 'high', 'text': f'풍속 {wind_kts:.0f}kt — 강풍'})
    elif wind_kts is not None and wind_kts >= 22:
        out.append({'level': 'mid', 'text': f'풍속 {wind_kts:.0f}kt — 바람 강함'})
    if vis_km is not None and vis_km < 1:
        out.append({'level': 'high', 'text': f'시정 {vis_km:.1f}km — 육안 식별 곤란'})
    elif vis_km is not None and vis_km < 3:
        out.append({'level': 'mid', 'text': f'시정 {vis_km:.1f}km — 시정 불량'})
    return out


def build_env(forecast: dict, marine: dict | None) -> dict:
    cur = forecast.get('current') or {}
    mcur = (marine or {}).get('current') or {}
    wind_ms = _r(cur.get('wind_speed_10m'))
    wind_dir = cur.get('wind_direction_10m')
    vis = cur.get('visibility')
    hs = _r(mcur.get('wave_height'), 2)
    wind_kts = _r(wind_ms * KN_PER_MS) if wind_ms is not None else None
    vis_km = _r(vis / 1000) if vis is not None else None

    hourly = forecast.get('hourly') or {}
    mhourly = (marine or {}).get('hourly') or {}
    waves = dict(zip(mhourly.get('time') or [], mhourly.get('wave_height') or []))
    winds, viss, temps = hourly.get('wind_speed_10m') or [], hourly.get('visibility') or [], hourly.get('temperature_2m') or []
    fc = []
    for i, t in enumerate(hourly.get('time') or []):
        w = winds[i] if i < len(winds) else None
        v = viss[i] if i < len(viss) else None
        tc = temps[i] if i < len(temps) else None
        fc.append({'time': _iso(t), 'hs': _r(waves.get(t), 2), 'wind_ms': _r(w), 'visibility_km': _r(v / 1000) if v is not None else None,
                   'air_temp': _r(tc)})

    return {
        'live': True, 'observed': _iso(cur.get('time')),
        'hs': hs, 'period': _r(mcur.get('wave_period')), 'sea_state': sea_state(hs),
        'wind_ms': wind_ms, 'wind_kts': wind_kts, 'wind_dir': wind_dir,
        'wind_cardinal': CARDINALS[round(wind_dir / 22.5) % 16] if wind_dir is not None else None,
        'visibility_km': vis_km, 'sst': _r(mcur.get('sea_surface_temperature')),
        'air_temp': _r(cur.get('temperature_2m')), 'humidity': cur.get('relative_humidity_2m'),
        'forecast': fc, 'impacts': _impacts(hs, wind_kts, vis_km),
    }


class Weather:
    """좌표(약 1km 칸)별로 10분 동안 기억한다. 받기에 실패하면 지난 값을 그대로 쓴다."""

    def __init__(self, allow_external: bool = False):
        self.allow_external = allow_external
        self._cache: dict[tuple[float, float], tuple[float, dict]] = {}

    async def get(self, http: httpx.AsyncClient, lat: float, lon: float) -> dict:
        if not self.allow_external:
            return {'live': False, 'error': '외부 기상 API가 꺼져 있습니다 (MOBILE_ALLOW_EXTERNAL_APIS=1 로 허용)'}
        key = coarse(lat, lon)
        hit = self._cache.get(key)
        if hit and time.time() - hit[0] < CACHE_TTL_S:
            return hit[1]
        common = {'latitude': key[0], 'longitude': key[1], 'timezone': 'GMT', 'forecast_hours': FORECAST_HOURS}
        try:
            fres, mres = await asyncio.gather(
                http.get(FORECAST_URL, timeout=TIMEOUT_S, params={
                    **common, 'wind_speed_unit': 'ms',
                    'current': 'temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,visibility',
                    'hourly': 'wind_speed_10m,visibility,temperature_2m'}),
                http.get(MARINE_URL, timeout=TIMEOUT_S, params={
                    **common, 'current': 'wave_height,wave_period,sea_surface_temperature', 'hourly': 'wave_height'}),
                return_exceptions=True)
            if isinstance(fres, BaseException):
                raise fres
            fres.raise_for_status()
            # 육지 좌표면 marine 이 오류를 줄 수 있다 — 바다 값만 비우고 대기 값은 보여 준다
            marine = mres.json() if not isinstance(mres, BaseException) and mres.status_code == 200 else None
            env = build_env(fres.json(), marine)
        except (httpx.HTTPError, ValueError) as e:
            if hit:
                return hit[1]
            return {'live': False, 'error': f'기상 정보를 받지 못했습니다 ({type(e).__name__})'}
        self._cache[key] = (time.time(), env)
        return env
