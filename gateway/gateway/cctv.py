"""공공 도로 CCTV (국가교통정보센터 ITS 오픈API). ATHENA 를 거치지 않고 게이트웨이가 직접 받는다.

- 인증키(ITS_API_KEY)는 게이트웨이에만 두고, 단말에는 CCTV 위치와 영상 주소만 준다.
- 전국 목록(고속도로 ex + 국도 its, 약 1만 대·3MB)을 한 번에 받아 몇 분 기억하고,
  단말이 보는 화면 범위만 잘라 준다. 범위마다 ITS 를 부르면 호출이 지도 이동 횟수만큼 늘기 때문이다.
- 영상(HLS)은 단말이 ITS 영상 서버에서 직접 받는다 (CORS 허용). 게이트웨이 대역폭을 쓰지 않는다.
- 인터넷이 필요하다. 폐쇄망·키 없음·외부 API 꺼짐이면 live=False 와 이유를 돌려준다.
- 외부 호출은 MOBILE_ALLOW_EXTERNAL_APIS=1 로 허용한 경우에만 한다 (기본 꺼짐).
"""
import asyncio
import hashlib
import time

import httpx

API_URL = 'https://openapi.its.go.kr:9443/cctvInfo'
ROADS = ('ex', 'its')  # ex: 고속도로, its: 국도
KOREA = {'minX': 124, 'maxX': 132, 'minY': 33, 'maxY': 39}
CCTV_TYPE = 4  # HTTPS 실시간 HLS — 단말이 HTTPS 라 http 영상(1)은 막힌다
TIMEOUT_S = 15.0
CACHE_TTL_S = 300.0
MAX_RESULTS = 500


def parse(payload: dict, road: str) -> list[dict]:
    """ITS 응답 → [{id, name, lat, lon, url, road}]. 좌표·주소가 없는 항목은 버린다."""
    out = []
    for item in ((payload.get('response') or {}).get('data') or []):
        lon, lat, url = item.get('coordx'), item.get('coordy'), item.get('cctvurl')
        if not lon or not lat or not url:
            continue
        name = str(item.get('cctvname') or 'CCTV').strip()
        # 영상 주소는 바뀔 수 있어 위치·이름으로 id 를 만든다 (목록을 새로 받아도 선택이 유지되게)
        cid = hashlib.sha1(f'{road}|{name}|{lon}|{lat}'.encode()).hexdigest()[:12]
        out.append({'id': cid, 'name': name, 'lat': float(lat), 'lon': float(lon), 'url': url, 'road': road})
    return out


class Cctv:
    """전국 목록을 CACHE_TTL_S 동안 기억한다. 받기에 실패하면 지난 목록을 그대로 쓴다."""

    def __init__(self, key: str, allow_external: bool = False):
        self.key = key
        self.allow_external = allow_external
        self._cams: list[dict] | None = None
        self._at = 0.0
        self._lock = asyncio.Lock()

    async def _refresh(self, http) -> None:
        async def one(road: str) -> list[dict]:
            res = await http.get(API_URL, timeout=TIMEOUT_S, params={
                'apiKey': self.key, 'type': road, 'cctvType': CCTV_TYPE, 'getType': 'json', **KOREA})
            res.raise_for_status()
            return parse(res.json(), road)
        parts = await asyncio.gather(*(one(r) for r in ROADS))
        self._cams = [c for part in parts for c in part]
        self._at = time.time()

    async def get(self, http, bbox: tuple[float, float, float, float]) -> dict:
        if not self.allow_external:
            return {'live': False, 'error': '외부 CCTV API가 꺼져 있습니다 (MOBILE_ALLOW_EXTERNAL_APIS=1 로 허용)', 'cameras': []}
        if not self.key:
            return {'live': False, 'error': 'CCTV 인증키(ITS_API_KEY)가 설정되지 않았습니다', 'cameras': []}
        error = None
        async with self._lock:  # 여러 단말이 동시에 불러도 ITS 는 한 번만 부른다
            if self._cams is None or time.time() - self._at >= CACHE_TTL_S:
                try:
                    await self._refresh(http)
                except (httpx.HTTPError, ValueError) as e:
                    error = f'CCTV 정보를 받지 못했습니다 ({type(e).__name__})'
        if self._cams is None:
            return {'live': False, 'error': error, 'cameras': []}
        w, s, e, n = bbox
        cams = [c for c in self._cams if w <= c['lon'] <= e and s <= c['lat'] <= n][:MAX_RESULTS]
        return {'live': True, 'cameras': cams, **({'error': error} if error else {})}
