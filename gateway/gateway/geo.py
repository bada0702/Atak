"""위경도 거리·좌표 계산 (게이트웨이 공용)."""
import math

NM_M = 1852.0
EARTH_R_M = 6371000.0
# 수 km 범위 평면 근사용 위도·경도 1도당 m
M_PER_DEG_LAT = 110_540.0
M_PER_DEG_LON = 111_320.0


def distance_nm(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """대권 거리 (해리, haversine)."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_R_M * math.asin(min(1.0, math.sqrt(a))) / NM_M


def offset(lon: float, lat: float, east_m: float, north_m: float) -> list[float]:
    """동·북 m 만큼 옮긴 좌표 (수 km 범위라 평면 근사로 충분)."""
    return [lon + east_m / (M_PER_DEG_LON * math.cos(math.radians(lat))), lat + north_m / M_PER_DEG_LAT]


def enu(a: list[float], b: list[float]) -> tuple[float, float]:
    """[lon, lat] a 에서 본 b 의 [동, 북] m (평면 근사)."""
    return ((b[0] - a[0]) * M_PER_DEG_LON * math.cos(math.radians(a[1])), (b[1] - a[1]) * M_PER_DEG_LAT)


def dist_m(a: list[float], b: list[float]) -> float:
    """[lon, lat] 두 점 사이 m (평면 근사)."""
    return math.hypot(*enu(a, b))
