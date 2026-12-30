"""모바일 게이트웨이 HTTP·WebSocket 서버.

- ATHENA 표적: 본체 /ws(또는 v4 DB)에서 받아 작전구역으로 걸러 단말에 변경분만 보낸다. ATHENA 에는 쓰지 않는다.
- 팀 공유: 위치(PLI)와 공유 객체(마커·선·구역·접촉 보고·요청·비상·교신)를 게이트웨이 안에서 단말끼리 나눈다.
"""
import asyncio
import gzip
import logging
import zlib
import time
import uuid
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path

import httpx
from fastapi import Depends, FastAPI, File, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import admin_api, athena_config, auth, copilot
from .weather import Weather
from .cctv import Cctv
from .config import Settings
from .buildings import ZOOM as BLD_ZOOM, BuildingTiles
from .dem import Dem, MAX_ZOOM as DEM_MAX_ZOOM
from .direct import DirectProvider
from .store import ECHELON_KO, ROLES, Forbidden, Store, StoreError, public_unit, public_user
from .cot import Cot
from .multicast import ConfigError, Multicast
from .meshcore_bridge import MeshCoreBridge, MeshCoreConfigError, MeshCoreUnavailable
from .ptt import PttManager
from .geo import NM_M, distance_nm
from .targets import TargetBook, apply, diff
from .upstream import Upstream
from .uav import UavError, UavSim
from .apollo import ApolloLink

log = logging.getLogger('gateway')

# 단말 → 게이트웨이 소스 이름 → ATHENA tile_server 소스, 확장자, 형식
TILE_SOURCES = {
    'vector': ('asia', 'pbf', 'application/x-protobuf'),
    'sat': ('sat', 'jpg', 'image/jpeg'),
}
TILE_MAX_ZOOM = 14
# 단말이 읽을 수 있는 ATHENA 정보 (읽기 전용 허용 목록). 같은 내용은 잠시 저장해 ATHENA 부하와 데이터를 줄인다.
ATHENA_READ = {
    'environment': '/api/v1/environment',
    'orders': '/api/v1/orders',
    'incidents': '/api/v1/incidents',
    'channels': '/api/v1/vtc/rooms',
    # 표적 부호 정의 (사용자 정의 부호 포함) — 지도 심볼을 ATHENA 와 같게 그린다
    'symbols': '/api/v1/symbols',
}
ATHENA_READ_TTL_S = 10.0
AUTH_TIMEOUT_S = 10
USER_RECHECK_S = 30
# 팀 공유 알림에 깨어나면 이만큼 기다렸다 한 번에 보낸다. 단말 N대가 위치를 보낼 때마다
# N개 세션이 모두 깨어나는 N² 처리를 세션당 초당 최대 1/WAKE_BATCH_S 번으로 묶는다.
WAKE_BATCH_S = 0.1
POSITION_MIN_INTERVAL_S = 1.0
UAV_TICK_S = 1.0
APOLLO_NOTIFY_S = 1.0  # apollo 는 초당 여러 번 보낸다 — 드론 위치만 바뀐 알림은 이 간격으로 묶는다
# 이동궤적: 단말(trail.ts)과 같은 기준 — 15m 이상 움직였고 오차 100m 이내인 위치만 점으로 남긴다
TRAIL_MIN_M = 15.0
TRAIL_MAX_ACCURACY_M = 100.0
TRAIL_PRUNE_EVERY_S = 3600.0
MIN_PASSWORD = 8
# 첨부 파일: 확장자 → (형식, 파일 앞부분 검사). 형식을 내용으로 확인해 HTML 등을 올려 실행하지 못하게 한다.
MAX_FILE_BYTES = 50 * 1024 * 1024
FILE_TYPES = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
    '.heic': 'image/heic', '.heif': 'image/heif', '.gif': 'image/gif',
    '.mp4': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.m4v': 'video/mp4', '.avi': 'video/x-msvideo',
    '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
}
# 사용자가 없을 때도 같은 시간이 걸리도록 비교에 쓰는 해시 (계정 존재 여부 노출 방지)
_DUMMY_HASH = auth.hash_password('dummy-password-for-timing')


def sniff_ok(mime: str, head: bytes) -> bool:
    if len(head) < 3:
        return False
    if mime == 'image/jpeg':
        return head[:3] == b'\xff\xd8\xff'
    if mime == 'image/png':
        return head[:8] == b'\x89PNG\r\n\x1a\n'
    if mime == 'image/webp':
        return head[:4] == b'RIFF' and head[8:12] == b'WEBP'
    if mime in ('image/heic', 'image/heif'):
        return len(head) >= 8 and head[4:8] == b'ftyp'
    if mime == 'image/gif':
        return head[:4] == b'GIF8'
    if mime in ('video/mp4', 'audio/mp4', 'video/quicktime'):
        if len(head) >= 8:
            return head[4:8] == b'ftyp' or head[4:8] in (b'moov', b'mdat', b'wide', b'free', b'skip', b'pnot', b'qt  ')
        return True
    if mime in ('video/webm', 'audio/webm'):
        return head[:4] == b'\x1a\x45\xdf\xa3'
    if mime == 'audio/ogg':
        return head[:4] == b'OggS'
    if mime == 'audio/mpeg':
        return head[:3] == b'ID3' or (len(head) > 1 and head[0] == 0xFF and head[1] & 0xE0 == 0xE0)
    if mime == 'audio/wav':
        return head[:4] == b'RIFF' and head[8:12] == b'WAVE'
    if mime.startswith('image/') or mime.startswith('video/') or mime.startswith('audio/'):
        return True
    return False


class LoginBody(BaseModel):
    username: str
    password: str


class PositionBody(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    accuracy: float | None = None
    heading: float | None = None  # 대지침로(COG, °)
    speed: float | None = None  # 대지속력(SOG, m/s)
    alt: float | None = None  # 고도(m)
    symbol: str | None = Field(default=None, max_length=40)
    state: str | None = Field(default=None, max_length=16)


class ObjectBody(BaseModel):
    kind: str
    scope: str = 'all'
    data: dict


class RelayBody(ObjectBody):
    """중계 요청 본문. 클라이언트가 author_id 를 보내도 쓰지 않는다 (작성자는 토큰 주체로 강제)."""


class UavBody(BaseModel):
    route: list[list[float]]
    target_id: str | None = Field(default=None, max_length=64)  # 표적에서 출격하면 정찰 임무를 그 표적에 연결


class AskBody(BaseModel):
    question: str = Field(min_length=1, max_length=copilot.MAX_QUESTION)
    # 단말의 현재 GPS (게이트웨이에 마지막으로 보고된 위치보다 새것). 없으면 마지막 보고 위치를 쓴다
    lat: float | None = Field(default=None, ge=-90, le=90)
    lon: float | None = Field(default=None, ge=-180, le=180)
    accuracy: float | None = None


class StatusBody(BaseModel):
    status: str
    note: str = ''
    debrief: dict | None = None  # 임무 결과 보고(status=reported)일 때만


class NetBody(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    password: str = Field(min_length=8, max_length=64)


class NetJoinBody(BaseModel):
    password: str = Field(min_length=1, max_length=64)


class NetMemberBody(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)


class AddMemberBody(BaseModel):
    username: str = Field(min_length=2, max_length=32)
    display_name: str = Field(min_length=1, max_length=40)
    callsign: str | None = Field(default=None, max_length=24)
    unit_id: str | None = None
    role: str = 'member'
    password: str


class EditSelfBody(BaseModel):
    username: str | None = Field(default=None, min_length=2, max_length=32)
    display_name: str | None = Field(default=None, min_length=1, max_length=40)
    callsign: str | None = Field(default=None, max_length=24)
    unit_id: str | None = None
    role: str | None = None
    current_password: str | None = None
    new_password: str | None = None


class JoinDecisionBody(BaseModel):
    approve: bool


class EditMemberBody(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=40)
    callsign: str | None = Field(default=None, max_length=24)
    unit_id: str | None = None
    role: str | None = None
    password: str | None = None


class EditUnitBody(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=40)
    echelon: str | None = None
    parent_id: str | None = None
    callsign: str | None = Field(default=None, max_length=24)


class AddUnitBody(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    echelon: str
    parent_id: str | None = None
    callsign: str | None = Field(default=None, max_length=24)


class Hub:
    """공유 정보가 바뀌면 접속 중인 모든 단말의 송신 루프를 깨운다."""

    def __init__(self):
        self.events: set[asyncio.Event] = set()

    def notify(self) -> None:
        for e in list(self.events):
            e.set()


class Positions:
    """팀원 위치. 바뀔 때마다 번호(v)를 올려 단말에 바뀐 것만 보낸다."""

    def __init__(self, store: Store, trail_keep_s: float = 30 * 86400):
        self.store = store
        self.trail_keep_s = trail_keep_s
        self._trail_last: dict[str, dict | None] = {}  # 사용자별 마지막 궤적 점 (DB 조회를 줄인다)
        self._trail_pruned = 0.0
        self.version = 0
        self.on_update = None  # 위치가 바뀌면 부른다 (멀티캐스트 송신)
        self.items: dict[str, dict] = {}
        users = {u['id']: u for u in store.list_users()}
        for p in store.list_positions():
            if p['user_id'] in users:
                self._set(users[p['user_id']], p, p['updated_at'])

    def _set(self, user: dict, pos: dict, ts: float) -> dict:
        self.version += 1
        item = {
            'user_id': user['id'], 'tn': user.get('tn'), 'username': user['username'], 'display_name': user['display_name'],
            'callsign': user.get('callsign'), 'unit_id': user['unit_id'], 'role': user['role'],
            'lat': round(float(pos['lat']), 6), 'lon': round(float(pos['lon']), 6),
            'accuracy': _r(pos.get('accuracy'), 0), 'heading': _r(pos.get('heading'), 0),
            'speed': _r(pos.get('speed'), 1), 'symbol': pos.get('symbol'), 'state': pos.get('state'),
            't': int(ts * 1000), 'v': self.version,
        }
        self.items[user['id']] = item
        return item

    def update(self, user: dict, pos: dict) -> bool:
        now = time.time()
        prev = self.items.get(user['id'])
        state_changed = prev is not None and prev.get('state') != pos.get('state')
        if prev and not state_changed and now - prev['t'] / 1000 < POSITION_MIN_INTERVAL_S:
            return False
        self.store.put_position(user['id'], pos, now)
        self._record_trail(user['id'], pos, now)
        item = self._set(user, pos, now)
        if self.on_update:
            self.on_update(item)
        return True

    def _record_trail(self, user_id: str, pos: dict, now: float) -> None:
        acc = pos.get('accuracy')
        if acc is not None and acc > TRAIL_MAX_ACCURACY_M:
            return  # 오차가 큰 위치는 궤적을 튀게 한다
        if user_id not in self._trail_last:
            self._trail_last[user_id] = self.store.last_trail_point(user_id)
        last = self._trail_last[user_id]
        lat, lon = round(float(pos['lat']), 6), round(float(pos['lon']), 6)
        if last and distance_nm(last['lat'], last['lon'], lat, lon) * NM_M < TRAIL_MIN_M:
            return
        cog = pos.get('heading')
        self.store.add_trail_point(user_id, lat, lon, now, alt=_r(pos.get('alt'), 1), sog=_r(pos.get('speed'), 2),
                                   cog=round(cog) % 360 if isinstance(cog, (int, float)) else None)
        self._trail_last[user_id] = {'lat': lat, 'lon': lon, 't': now}
        if now - self._trail_pruned > TRAIL_PRUNE_EVERY_S:
            self._trail_pruned = now
            self.store.prune_trail(now - self.trail_keep_s)

    def clear_trail(self, user_id: str) -> None:
        self.store.clear_trail(user_id)
        self._trail_last[user_id] = None

    def remove(self, user_id: str) -> None:
        if self.items.pop(user_id, None) is not None:
            self.version += 1

    def since(self, v: int) -> list[dict]:
        return [p for p in self.items.values() if p['v'] > v]


def _r(value, digits):
    try:
        return None if value is None else round(float(value), digits)
    except (TypeError, ValueError):
        return None


def _own_mobile_id(store: Store):
    """mobile- 를 뗀 표적 id 가 이 게이트웨이가 만든 것인가 (접촉 보고·마커 객체, 또는 pos-<사용자 id>).
    지운 객체도 DB 에 남아 있으므로 되돌아온 삭제도 내 것으로 본다."""
    def is_own(oid: str) -> bool:
        if oid.startswith('pos-'):
            return store.get_user(oid[4:]) is not None
        return store.get_object(oid) is not None
    return is_own


def create_app(settings: Settings, store: Store | None = None, start_upstream: bool = True) -> FastAPI:
    # 관리자가 대시보드에서 저장한 ATHENA 서버 설정이 환경변수 기본값보다 앞선다
    env_settings = settings
    settings = replace(settings, **athena_config.load(settings.data_dir))
    store = store or Store(settings.data_dir / 'mobile.db')
    signer = auth.TokenSigner(auth.load_secret(settings.data_dir / 'secret.key'),
                              admin_api.load_token_ttl(settings.data_dir, settings.token_ttl_s))
    throttle = auth.LoginThrottle()
    book = TargetBook()
    direct = DirectProvider() if start_upstream else None
    upstream = Upstream(settings.athena_ws_url, settings.athena_verify_tls, book, direct=direct)
    hub = Hub()
    positions = Positions(store, trail_keep_s=settings.trail_keep_days * 86400)
    mcast = Multicast(settings.data_dir / 'multicast.json', upstream,
                      contacts=lambda: store.live_objects('contact', 'all') + store.live_objects('marker', 'all'), positions=lambda: list(positions.items.values()),
                      removed=store.removed_mobile_targets, is_own=_own_mobile_id(store))
    cot = Cot(settings.data_dir / 'cot.json', book,
              contacts=lambda: store.live_objects('contact', 'all') + store.live_objects('marker', 'all'),
              positions=lambda: list(positions.items.values()), removed=store.removed_mobile_targets,
              athena=lambda: list(book.view(None).values()))
    # 지휘소 MeshCore 브리지 — 기본 비활성(enabled=False). 꺼져 있으면 start() 가 아무 것도 하지 않는다
    meshcore = MeshCoreBridge(settings.data_dir / 'meshcore.json', store=store, positions=positions, hub=hub,
                              settings=settings)

    def object_changed(obj: dict) -> None:
        """공유 객체가 바뀌면 ATHENA 멀티캐스트와 ATAK CoT, (켜져 있으면) MeshCore 음영 단말에 알린다."""
        mcast.object_changed(obj)
        cot.object_changed(obj)
        meshcore.object_changed(obj)

    def position_changed(pos: dict) -> None:
        mcast.position_changed(pos)
        cot.position_changed(pos)
        meshcore.position_changed(pos)
    positions.on_update = position_changed
    files_dir = settings.data_dir / 'files'
    files_dir.mkdir(parents=True, exist_ok=True)

    def save_ptt_recording(user: dict, net_id: str, wav: bytes, duration_s: float, sample_rate: int):
        """무전 기록을 기존 교신(msg) + 음성 파일로 남긴다 (교신 탭에서 다시 듣기). 실패해도 무전은 계속된다."""
        try:
            secs = max(1, int(round(duration_s)))
            rec = store.add_file(user['id'], f'ptt_{int(time.time())}.wav', 'audio/wav', len(wav))
            (files_dir / rec['id']).write_bytes(wav)
            obj_id = 'ptt' + uuid.uuid4().hex[:10]
            scope = 'unit' if net_id.startswith('unit:') else 'all'
            data = {
                'channel': net_id,
                'text': f'무전 {secs}초',
                'duration': secs,
                'file': {'id': rec['id'], 'url': f"/api/files/{rec['id']}", 'mime': 'audio/wav', 'size': len(wav)},
                'ptt': True,
            }
            obj, changed = store.put_object(user, obj_id, 'msg', data, scope=scope)
            if changed:
                object_changed(obj)
                hub.notify()
            return obj
        except Exception as e:
            log.warning('무전 기록 저장 실패: %s', e)
            return None

    ptt = PttManager(store, on_recording=save_ptt_recording)
    dem = Dem(settings.dem_dir)
    bld = BuildingTiles(settings.buildings_file or settings.dem_dir / 'buildings.mbtiles')

    uav = UavSim(store, targets=lambda: list(book.view(None).values()))
    apollo = ApolloLink(settings.apollo_ws_url, book, store)
    apollo_notified = [0.0]

    def apollo_changed(changed: list[dict]) -> None:
        for obj in changed:
            object_changed(obj)
        now = time.monotonic()
        if changed or now - apollo_notified[0] >= APOLLO_NOTIFY_S:
            apollo_notified[0] = now
            hub.notify()

    def drones() -> list[dict]:
        return uav.view() + apollo.drones()

    async def uav_loop():
        """드론 시뮬레이션: 떠 있는 드론이 있을 때만 1초마다 진행하고 단말을 깨운다."""
        while True:
            await asyncio.sleep(UAV_TICK_S)
            if not uav.active:
                continue
            try:
                for obj in uav.tick():
                    object_changed(obj)
            except Exception:
                log.exception('uav tick 실패')
            hub.notify()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.http = httpx.AsyncClient(verify=settings.athena_verify_tls, timeout=5.0)
        task = asyncio.create_task(upstream.run()) if start_upstream else None
        uav_task = asyncio.create_task(uav_loop())
        apollo_task = asyncio.create_task(apollo.run(apollo_changed)) if start_upstream and settings.apollo_ws_url else None
        await mcast.start()
        await cot.start()
        await meshcore.start()
        try:
            yield
        finally:
            mcast.stop()
            cot.stop()
            meshcore.stop()
            if task:
                task.cancel()
            uav_task.cancel()
            if apollo_task:
                apollo_task.cancel()
            await app.state.http.aclose()

    app = FastAPI(title='ATHENA Mobile Gateway', lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.store, app.state.book, app.state.upstream, app.state.signer = store, book, upstream, signer
    app.state.hub, app.state.positions, app.state.mcast, app.state.uav = hub, positions, mcast, uav
    app.state.cot = cot
    app.state.meshcore = meshcore
    app.state.ptt = ptt
    app.add_middleware(GZipMiddleware, minimum_size=512)

    @app.middleware('http')
    async def security_headers(request: Request, call_next):
        response = await call_next(request)
        response.headers.setdefault('X-Content-Type-Options', 'nosniff')
        response.headers.setdefault('Referrer-Policy', 'no-referrer')
        return response

    def bearer(request: Request) -> str:
        header = request.headers.get('authorization', '')
        return header[7:].strip() if header.lower().startswith('bearer ') else ''

    def authenticate(token) -> dict | None:
        payload = signer.verify(token)
        if not payload:
            return None
        if store.is_token_revoked(payload.get('jti')):
            return None
        user = store.get_user(payload.get('sub', ''))
        if not user or not user['active'] or user['token_version'] != payload.get('ver'):
            return None
        return user

    def current_user(request: Request) -> dict:
        # HTTP 인증은 Authorization: Bearer 헤더만 받는다. ?token= 쿼리·쿠키는 access log·방문기록에
        # 토큰이 평문으로 남으므로 받지 않는다 (파일 미리보기는 useFileUrl 의 blob URL 사용).
        user = authenticate(bearer(request))
        if not user:
            raise HTTPException(401, '로그인이 필요합니다')
        return user

    def session_info(user: dict) -> dict:
        return {'user': public_user(user), 'unit': public_unit(store.get_unit(user['unit_id'])),
                'ao': store.effective_ao(user['unit_id']), 'buildings': bld.available}

    def guard(fn, *args):
        """저장소 오류를 HTTP 오류로."""
        try:
            return fn(*args)
        except Forbidden as e:
            raise HTTPException(403, str(e)) from e
        except StoreError as e:
            raise HTTPException(400, str(e)) from e

    # ── 인증 ──
    @app.post('/api/auth/login')
    async def login(body: LoginBody, request: Request):
        key = (body.username.strip().lower(), request.client.host if request.client else '')
        wait = throttle.locked_for(key)
        if wait:
            raise HTTPException(429, f'로그인 실패가 많습니다. {int(wait) + 1}초 뒤 다시 시도하세요')
        user = store.get_user_by_username(body.username.strip())
        ok = await asyncio.to_thread(auth.verify_password, body.password,
                                     user['password_hash'] if user else _DUMMY_HASH)
        if not user or not ok or not user['active']:
            throttle.failed(key)
            raise HTTPException(401, '아이디 또는 비밀번호가 맞지 않습니다')
        throttle.succeeded(key)
        store.mark_token_issued(user['id'], signer.ttl_s)
        return {'token': signer.issue(user['id'], user['token_version']),
                'expires_in': signer.ttl_s, **session_info(user)}

    @app.post('/api/auth/refresh')
    async def refresh_token(request: Request, user: dict = Depends(current_user)):
        """토큰 갱신(회전): 지금 쓰는 토큰을 즉시 폐기하고 새 토큰을 발급한다.
        - 이전 토큰을 다시 쓸 수 없고, 같은 사용자의 다른 단말 토큰은 유지된다.
        - 무효·폐기된 토큰은 current_user 에서 401 이므로 다시 로그인해야 한다."""
        payload = signer.verify(bearer(request)) or {}
        if payload.get('jti'):
            store.revoke_token(payload['jti'], int(payload.get('exp', 0)))
        else:  # jti 가 없는 옛 토큰은 버전을 올려 확실히 폐기한다
            store.revoke_tokens(user['username'])
            user = store.get_user(user['id']) or user
        store.mark_token_issued(user['id'], signer.ttl_s)
        return {'token': signer.issue(user['id'], user['token_version']), 'expires_in': signer.ttl_s, **session_info(user)}

    @app.post('/api/auth/logout')
    async def logout(user: dict = Depends(current_user)):
        """로그아웃: 사용자의 token_version 을 올려 발급된 모든 토큰을 즉시 무효로 한다.
        (접속 중인 WebSocket 은 30초 안의 토큰 재확인에서 4401 로 끊긴다.)"""
        store.revoke_tokens(user['username'])
        hub.notify()
        return {'success': True}

    @app.get('/api/me')
    async def me(user: dict = Depends(current_user)):
        return session_info(user)

    @app.patch('/api/me')
    async def edit_me(body: EditSelfBody, user: dict = Depends(current_user)):
        """개인 설정. 아이디·비밀번호는 현재 비밀번호를 확인하고 바꾼다.
        소속·보직은 권한에 걸리므로 범위를 둔다: 관리자는 전부, 지휘자는 자기 계통 안에서 옮기거나 대원으로 내려오기, 대원은 불가."""
        fields = body.model_dump(exclude_unset=True)
        new_username = (fields.get('username') or '').strip()
        change_id = bool(new_username) and new_username != user['username']
        new_password = fields.get('new_password') or ''
        if change_id or new_password:
            ok = await asyncio.to_thread(auth.verify_password, fields.get('current_password') or '', user['password_hash'])
            if not ok:
                raise HTTPException(403, '현재 비밀번호가 맞지 않습니다')
        if new_password and len(new_password) < MIN_PASSWORD:
            raise HTTPException(400, f'비밀번호는 {MIN_PASSWORD}자 이상이어야 합니다')

        updates: dict = {}
        if fields.get('display_name'):
            updates['display_name'] = fields['display_name']
        if 'callsign' in fields:
            updates['callsign'] = fields['callsign']
        new_unit = fields.get('unit_id')
        if new_unit and new_unit != user['unit_id']:
            if not store.get_unit(new_unit):
                raise HTTPException(400, '없는 제대입니다')
            # 관리자, 그리고 자기 계통 안에서 옮기는 지휘자는 바로 옮긴다.
            # 그 밖에는 요청만 걸어 두고, 옮겨 갈 제대의 지휘자(또는 관리자)가 승인해야 소속이 바뀐다.
            if user['role'] == 'admin' or (user['role'] == 'leader' and store.is_under(new_unit, user['unit_id'])):
                updates['unit_id'] = new_unit
            else:
                updates['pending_unit_id'] = new_unit
        elif new_unit and user.get('pending_unit_id'):
            updates['pending_unit_id'] = None  # 지금 소속을 다시 고르면 요청 취소
        new_role = fields.get('role')
        if new_role and new_role != user['role'] and updates.get('role') != 'member':
            if new_role not in ROLES:
                raise HTTPException(400, '없는 보직입니다')
            if ROLES.index(new_role) > ROLES.index(user['role']):
                raise HTTPException(403, '보직을 스스로 올릴 수 없습니다. 상위 지휘자·관리자에게 요청하세요')
            if user['role'] == 'admin' and store.count_admins() <= 1:
                raise HTTPException(400, '마지막 관리자는 보직을 내릴 수 없습니다')
            updates['role'] = new_role

        updated = guard(store.update_user, user['id'], updates)
        if change_id:
            updated = guard(store.set_username, user['id'], new_username)
        if new_password:
            pw_hash = await asyncio.to_thread(auth.hash_password, new_password)
            updated = store.set_password(updated['username'], pw_hash)
        item = positions.items.get(user['id'])
        if item:
            positions.version += 1
            item.update(username=updated['username'], display_name=updated['display_name'], callsign=updated['callsign'],
                        unit_id=updated['unit_id'], role=updated['role'], v=positions.version)
        hub.notify()
        # 비밀번호를 바꾸면 기존 토큰이 모두 무효가 되므로 이 단말에는 새 토큰을 준다
        store.mark_token_issued(updated['id'], signer.ttl_s)
        return {'token': signer.issue(updated['id'], updated['token_version']), **session_info(updated)}

    # ── 상태·표적 (ATHENA, 읽기 전용) ──
    @app.get('/api/status')
    async def status(user: dict = Depends(current_user)):
        return {'athena': upstream.status(), 'targets': len(book.view(store.effective_ao(user['unit_id'])))}

    # ── ATHENA 멀티캐스트 연동 (보기는 누구나, 바꾸기는 관리자만) ──
    @app.get('/api/multicast')
    async def multicast_status(user: dict = Depends(current_user)):
        return mcast.status()

    @app.put('/api/multicast')
    async def multicast_configure(body: dict, user: dict = Depends(current_user)):
        if user['role'] != 'admin':
            raise HTTPException(403, '멀티캐스트 설정은 관리자만 바꿀 수 있습니다')
        try:
            return await mcast.configure(body)
        except ConfigError as e:
            raise HTTPException(400, str(e)) from e

    # ── ATAK CoT 연동 (보기는 누구나, 바꾸기는 관리자만) ──
    @app.get('/api/cot')
    async def cot_status(user: dict = Depends(current_user)):
        return cot.status()

    @app.put('/api/cot')
    async def cot_configure(body: dict, user: dict = Depends(current_user)):
        if user['role'] != 'admin':
            raise HTTPException(403, 'ATAK 연동 설정은 관리자만 바꿀 수 있습니다')
        try:
            return await cot.configure(body)
        except ConfigError as e:
            raise HTTPException(400, str(e)) from e

    # ── MeshCore 지휘소 브리지 (상태는 로그인 사용자, 설정·송신은 관리자) ──
    @app.get('/api/meshcore')
    async def meshcore_status(user: dict = Depends(current_user)):
        """브리지 상태·통계. 채널 secret·BLE PIN 은 절대 싣지 않는다(`has_secret`/`has_ble_pin` 만)."""
        return meshcore.status()

    @app.put('/api/meshcore')
    async def meshcore_configure(body: dict, user: dict = Depends(current_user)):
        if user['role'] != 'admin':
            raise HTTPException(403, 'MeshCore 설정은 관리자만 바꿀 수 있습니다')
        try:
            return await meshcore.configure(body)
        except MeshCoreConfigError as e:
            raise HTTPException(400, str(e)) from e

    @app.post('/api/meshcore/send')
    async def meshcore_send(body: dict, user: dict = Depends(current_user)):
        """단문 전술 텍스트(0x05)를 작전 채널로 내보낸다 (관리자·벤치 시험용)."""
        if user['role'] != 'admin':
            raise HTTPException(403, 'MeshCore 송신은 관리자만 할 수 있습니다')
        try:
            return meshcore.send_text(str((body or {}).get('text') or ''))
        except MeshCoreConfigError as e:
            raise HTTPException(400, str(e)) from e
        except MeshCoreUnavailable as e:
            raise HTTPException(409, str(e)) from e

    # ── ATHENA 서버 설정 (관리자 대시보드) — 저장하면 재시작 없이 바로 적용 ──
    def athena_settings_view() -> dict:
        saved = athena_config.load(settings.data_dir)
        return {
            'config': {k: getattr(settings, k) for k in athena_config.FIELDS},
            'defaults': {k: getattr(env_settings, k) for k in athena_config.FIELDS},
            'saved': sorted(saved),
            'ws_url': settings.athena_ws_url,
            'status': {**upstream.status(), 'targets': len(book.view(None))},
            'direct': {'available': bool(direct and direct.is_available), 'path': str(direct.v4_root) if direct else None},
        }

    async def apply_athena_settings(cfg: dict) -> None:
        nonlocal settings
        old = settings
        settings = replace(env_settings, **cfg)
        if (settings.athena_url, settings.athena_verify_tls) != (old.athena_url, old.athena_verify_tls):
            read_cache.clear()
            if settings.athena_verify_tls != old.athena_verify_tls and hasattr(app.state, 'http'):
                # 진행 중인 요청이 끝나도록 옛 연결은 잠시 뒤에 닫는다
                prev, app.state.http = app.state.http, httpx.AsyncClient(verify=settings.athena_verify_tls, timeout=5.0)

                async def close_later():
                    await asyncio.sleep(30)
                    await prev.aclose()
                asyncio.create_task(close_later())
            await upstream.reconfigure(settings.athena_ws_url, settings.athena_verify_tls)

    def require_admin(user: dict) -> None:
        if user['role'] != 'admin':
            raise HTTPException(403, '관리자만 쓸 수 있습니다')

    @app.get('/api/admin/settings/athena')
    async def get_athena_settings(user: dict = Depends(current_user)):
        require_admin(user)
        return athena_settings_view()

    @app.put('/api/admin/settings/athena')
    async def put_athena_settings(body: dict, user: dict = Depends(current_user)):
        require_admin(user)
        try:
            cfg = {**athena_config.load(settings.data_dir), **athena_config.validate(body)}
        except athena_config.ConfigError as e:
            raise HTTPException(400, str(e)) from e
        # 환경변수 기본값과 같은 칸은 저장하지 않는다 (나중에 환경변수를 바꾸면 따라가게)
        cfg = {k: v for k, v in cfg.items() if v != getattr(env_settings, k)}
        if cfg:
            athena_config.save(settings.data_dir, cfg)
        else:
            athena_config.clear(settings.data_dir)
        await apply_athena_settings(cfg)
        log.info('ATHENA 서버 설정 변경 (%s): %s', user['username'], cfg or '환경변수 기본값')
        return athena_settings_view()

    @app.delete('/api/admin/settings/athena')
    async def reset_athena_settings(user: dict = Depends(current_user)):
        require_admin(user)
        athena_config.clear(settings.data_dir)
        await apply_athena_settings({})
        return athena_settings_view()

    @app.post('/api/admin/settings/athena/test')
    async def test_athena_settings(body: dict, user: dict = Depends(current_user)):
        """저장하기 전에 주소가 닿는지 본다: ATHENA 부호 목록(/api/v1/symbols)을 한 번 읽는다."""
        require_admin(user)
        raw = {'athena_url': body.get('athena_url', settings.athena_url),
               'athena_verify_tls': body.get('athena_verify_tls', settings.athena_verify_tls)}
        if 'ollama_url' in body:  # 받은 경우에만 검증(로컬·사설망만 허용)
            raw['ollama_url'] = body['ollama_url']
        try:
            cfg = athena_config.validate(raw)
        except athena_config.ConfigError as e:
            raise HTTPException(400, str(e)) from e
        t0 = time.monotonic()
        try:
            async with httpx.AsyncClient(verify=cfg['athena_verify_tls'], timeout=5.0) as client:
                res = await client.get(cfg['athena_url'] + '/api/v1/symbols')
            ms = round((time.monotonic() - t0) * 1000)
            ok = res.status_code < 500
            return {'ok': ok, 'status_code': res.status_code, 'ms': ms,
                    'message': f'응답 {res.status_code} · {ms}ms' + ('' if res.status_code == 200 else ' (ATHENA API 경로를 확인하세요)')}
        except httpx.ConnectError as e:
            msg = 'TLS 인증서 검증 실패 — 자체 서명 인증서면 검증을 끄세요' if 'CERTIFICATE' in str(e).upper() else f'연결 실패: {e}'
            return {'ok': False, 'status_code': None, 'ms': None, 'message': msg}
        except httpx.HTTPError as e:
            return {'ok': False, 'status_code': None, 'ms': None, 'message': f'{type(e).__name__}: {e}' if str(e) else f'{type(e).__name__} (시간 초과 등)'}

    @app.get('/api/targets')
    async def targets(all: bool = False, user: dict = Depends(current_user)):
        """작전구역 안 표적. all=1 은 관리자만 — 작전구역과 상관없이 전부."""
        ao = None if all and user['role'] == 'admin' else store.effective_ao(user['unit_id'])
        return list(book.view(ao).values())

    # ── 팀 위치 (PLI) ──
    @app.post('/api/me/pos')
    async def report_position(body: PositionBody, user: dict = Depends(current_user)):
        if positions.update(user, body.model_dump()):
            hub.notify()
        return {'success': True}

    # ── 내 이동궤적 (DB 보관, 기본 30일) ──
    def trail_of(user_id: str, hours: float, since: float | None, until: float | None) -> list[dict]:
        # since/until(ms): 경로추적 달력의 일자·기간 조회. 없으면 최근 hours 시간
        if since is None:
            since_s = 0.0 if until is not None else time.time() - max(0.0, min(hours * 3600, positions.trail_keep_s))
        else:
            since_s = since / 1000
        pts = store.list_trail(user_id, since_s, until / 1000 if until is not None else None)
        return [{'lat': p['lat'], 'lon': p['lon'], 't': int(p['t'] * 1000),
                 'alt': p['alt'], 'sog': p['sog'], 'cog': p['cog']} for p in pts]

    @app.get('/api/me/trail')
    async def my_trail(hours: float = 24, since: float | None = None, until: float | None = None,
                       user: dict = Depends(current_user)):
        return trail_of(user['id'], hours, since, until)

    # 관리자 상황도: 대원 경로 조회
    @app.get('/api/admin/users/{user_id}/trail')
    async def user_trail(user_id: str, hours: float = 24, since: float | None = None, until: float | None = None,
                         user: dict = Depends(current_user)):
        if user['role'] != 'admin':
            raise HTTPException(403, '관리자만 쓸 수 있습니다')
        return trail_of(user_id, hours, since, until)

    @app.delete('/api/me/trail')
    async def clear_my_trail(user: dict = Depends(current_user)):
        positions.clear_trail(user['id'])
        return {'success': True}

    @app.get('/api/team/positions')
    async def team_positions(user: dict = Depends(current_user)):
        return list(positions.items.values())

    # ── 팀 공유 객체 ──
    @app.get('/api/objects')
    async def list_objects(since: int = 0, user: dict = Depends(current_user)):
        items, seq, more = store.objects_since(user, max(0, since))
        return {'items': items, 'seq': seq, 'more': more}

    @app.put('/api/objects/{obj_id}')
    async def put_object(obj_id: str, body: ObjectBody, user: dict = Depends(current_user)):
        obj, changed = guard(store.put_object, user, obj_id, body.kind, body.data, body.scope)
        if changed:
            hub.notify()
            object_changed(obj)
        return obj

    @app.put('/api/objects/{obj_id}/relay')
    async def relay_object(obj_id: str, body: RelayBody, user: dict = Depends(current_user)):
        # 작성자는 토큰 주체만 쓴다. 본문의 author_id 는 읽지 않는다
        obj, changed = guard(store.relay_object, user, obj_id, body.kind, body.data, body.scope)
        if changed:
            hub.notify()
            object_changed(obj)
        return obj

    @app.delete('/api/objects/{obj_id}')
    async def delete_object(obj_id: str, user: dict = Depends(current_user)):
        obj = guard(store.delete_object, user, obj_id)
        if obj is None:
            return {'success': True, 'id': obj_id}  # 이미 없으면 성공 (재전송)
        hub.notify()
        object_changed(obj)
        return {'success': True, 'id': obj_id}

    @app.post('/api/objects/{obj_id}/ack')
    async def ack_object(obj_id: str, user: dict = Depends(current_user)):
        obj = guard(store.ack_object, user, obj_id)
        hub.notify()
        return obj

    @app.post('/api/objects/{obj_id}/status')
    async def object_status(obj_id: str, body: StatusBody, user: dict = Depends(current_user)):
        obj = guard(store.set_request_status, user, obj_id, body.status, body.note, body.debrief)
        hub.notify()
        return obj

    # ── 드론 정찰 (시뮬레이션) ──
    @app.get('/api/uav')
    async def list_uav(user: dict = Depends(current_user)):
        return drones()

    @app.post('/api/uav')
    async def launch_uav(body: UavBody, user: dict = Depends(current_user)):
        try:
            sortie = uav.launch(user, body.route, target_id=body.target_id)
        except UavError as e:
            raise HTTPException(400, str(e)) from e
        hub.notify()
        return sortie

    @app.delete('/api/uav/{sid}')
    async def stop_uav(sid: str, user: dict = Depends(current_user)):
        try:
            found = uav.stop(user, sid)
        except PermissionError as e:
            raise HTTPException(403, str(e)) from e
        if not found:
            raise HTTPException(404, '없는 드론입니다')
        hub.notify()
        return {'success': True, 'id': sid}

    # ── 첨부 파일 (사진·동영상·음성) — 로그인한 단말만 올리고 받는다 ──
    @app.post('/api/files')
    async def upload_file(file: UploadFile = File(...), user: dict = Depends(current_user)):
        ext = Path(file.filename or '').suffix.lower()
        mime = FILE_TYPES.get(ext)
        if not mime and file.content_type:
            ct = file.content_type.lower().split(';')[0].strip()
            if ct in FILE_TYPES.values():
                mime = ct
            elif ct.startswith('image/'):
                mime = ct if ct in ('image/jpeg', 'image/png', 'image/webp', 'image/heic') else 'image/jpeg'
            elif ct.startswith('video/'):
                mime = ct if ct in ('video/mp4', 'video/webm', 'video/quicktime') else 'video/mp4'
            elif ct.startswith('audio/'):
                mime = 'audio/webm'
        if not mime and (file.filename or '').startswith('photo'):
            mime = 'image/jpeg'
        if not mime:
            raise HTTPException(415, f'올릴 수 없는 형식입니다 ({", ".join(sorted(FILE_TYPES))})')
        if ext == '.webm' and (file.content_type or '').startswith('audio/'):
            mime = 'audio/webm'
        fid_tmp = files_dir / f'.{uuid.uuid4().hex}.part'
        size, head = 0, b''
        try:
            with fid_tmp.open('wb') as out:
                while chunk := await file.read(256 * 1024):
                    if not head:
                        head = chunk[:16]
                    size += len(chunk)
                    if size > MAX_FILE_BYTES:
                        raise HTTPException(413, f'파일은 {MAX_FILE_BYTES // 1024 // 1024}MB 까지입니다')
                    out.write(chunk)
            if not size or not sniff_ok(mime, head):
                raise HTTPException(415, '파일 내용이 형식과 맞지 않습니다')
            rec = store.add_file(user['id'], Path(file.filename or 'file').name[:80], mime, size)
            fid_tmp.replace(files_dir / rec['id'])
        finally:
            fid_tmp.unlink(missing_ok=True)
        return {'id': rec['id'], 'url': f"/api/files/{rec['id']}", 'mime': mime, 'size': size}

    @app.get('/api/files/{fid}')
    async def get_file(fid: str, user: dict = Depends(current_user)):
        rec = store.get_file(fid) if fid.isalnum() and len(fid) == 32 else None
        path = files_dir / fid
        if not rec or not path.is_file():
            raise HTTPException(404, '없는 파일')
        if not store.can_read_file(user, fid):
            raise HTTPException(403, '이 파일을 볼 권한이 없습니다')
        return FileResponse(path, media_type=rec['mime'], headers={
            'Cache-Control': 'private, max-age=86400',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'Content-Disposition': 'inline',
        })

    # ── 팀원 (조회는 누구나, 관리는 지휘자가 자기 제대와 그 아래만) ──
    @app.get('/api/team/members')
    async def list_team_members(user: dict = Depends(current_user)):
        units = {u['id']: u for u in store.list_units()}
        return [{
            **public_user(u), 'unit_name': units.get(u['unit_id'], {}).get('name', '-'), 'active': bool(u['active']),
            'manageable': store.can_command(user, u['unit_id']) and u['id'] != user['id']
                          and not (u['role'] == 'admin' and user['role'] != 'admin'),
            'pending_unit_name': units.get(u.get('pending_unit_id') or '', {}).get('name'),
            'approvable': bool(u.get('pending_unit_id')) and u['id'] != user['id']
                          and store.can_command(user, u['pending_unit_id']),
            **(token_dates(u) if user['role'] == 'admin' else {}),
        } for u in store.list_users()]

    def token_dates(u: dict) -> dict:
        """관리자용 토큰 정보: 마지막 발급(로그인)·만료 예정·마지막 폐기 (비밀번호 초기화 포함)."""
        issued = u.get('token_issued_at')
        expires = u.get('token_expires_at')
        return {'token_issued_at': issued, 'token_expires_at': expires, 'tokens_revoked_at': u.get('tokens_revoked_at')}

    def manageable(actor: dict, member_id: str) -> dict:
        target = store.get_user(member_id)
        if not target:
            raise HTTPException(404, '팀원을 찾을 수 없습니다')
        if target['id'] == actor['id']:
            raise HTTPException(400, '본인 계정은 여기서 바꿀 수 없습니다')
        if not store.can_command(actor, target['unit_id']) or (target['role'] == 'admin' and actor['role'] != 'admin'):
            raise HTTPException(403, '이 팀원을 관리할 권한이 없습니다')
        return target

    @app.post('/api/team/members')
    async def add_team_member(body: AddMemberBody, user: dict = Depends(current_user)):
        unit_id = body.unit_id or user['unit_id']
        if not store.get_unit(unit_id):
            raise HTTPException(400, '없는 제대입니다')
        if not store.can_command(user, unit_id):
            raise HTTPException(403, '자기 제대와 그 아래 제대에만 팀원을 둘 수 있습니다')
        if body.role not in ROLES or (body.role == 'admin' and user['role'] != 'admin'):
            raise HTTPException(403, '지정할 수 없는 역할입니다')
        if len(body.password) < MIN_PASSWORD:
            raise HTTPException(400, f'비밀번호는 {MIN_PASSWORD}자 이상이어야 합니다')
        pw_hash = await asyncio.to_thread(auth.hash_password, body.password)
        new_u = guard(store.add_user, body.username.strip(), body.display_name.strip(), unit_id, pw_hash,
                      body.callsign.strip() if body.callsign else None, body.role)
        return {'success': True, 'member': public_user(new_u)}

    @app.patch('/api/team/members/{member_id}')
    async def edit_team_member(member_id: str, body: EditMemberBody, user: dict = Depends(current_user)):
        """팀원 고치기: 이름·호출부호·소속·역할, 비밀번호 재설정(넣으면 그 팀원은 다시 로그인해야 한다)."""
        target = manageable(user, member_id)
        fields = body.model_dump(exclude_unset=True)
        password = fields.pop('password', None)
        if fields.get('display_name') is None:
            fields.pop('display_name', None)
        if fields.get('unit_id') is None:
            fields.pop('unit_id', None)
        if fields.get('role') is None:
            fields.pop('role', None)
        if 'unit_id' in fields and fields['unit_id'] != target['unit_id']:
            if not store.get_unit(fields['unit_id']):
                raise HTTPException(400, '없는 제대입니다')
            if not store.can_command(user, fields['unit_id']):
                raise HTTPException(403, '자기 제대와 그 아래 제대로만 옮길 수 있습니다')
        if 'role' in fields and (fields['role'] not in ROLES or (fields['role'] == 'admin' and user['role'] != 'admin')):
            raise HTTPException(403, '지정할 수 없는 역할입니다')
        if password:
            if len(password) < MIN_PASSWORD:
                raise HTTPException(400, f'비밀번호는 {MIN_PASSWORD}자 이상이어야 합니다')
        updated = guard(store.update_user, member_id, fields)
        if password:
            pw_hash = await asyncio.to_thread(auth.hash_password, password)
            store.set_password(updated['username'], pw_hash)
        item = positions.items.get(member_id)
        if item:
            positions.version += 1
            item.update(display_name=updated['display_name'], callsign=updated['callsign'], unit_id=updated['unit_id'],
                        role=updated['role'], v=positions.version)
        hub.notify()
        return {'success': True, 'member': public_user(updated)}

    @app.post('/api/team/members/{member_id}/join')
    async def decide_join(member_id: str, body: JoinDecisionBody, user: dict = Depends(current_user)):
        """소속 변경 요청 승인·거절. 옮겨 갈 제대를 지휘하는 사람(또는 관리자)만 한다."""
        target = store.get_user(member_id)
        dest = target.get('pending_unit_id') if target else None
        if not target or not dest:
            raise HTTPException(400, '처리할 소속 변경 요청이 없습니다')
        if target['id'] == user['id'] or not store.can_command(user, dest):
            raise HTTPException(403, '이 요청을 처리할 권한이 없습니다')
        if not body.approve:
            updated = guard(store.update_user, member_id, {'pending_unit_id': None})
            return {'success': True, 'approved': False, 'member': public_user(updated)}
        fields: dict = {'unit_id': dest}
        # 다른 계통에서 온 지휘자는 옮긴 계통의 지휘권을 자동으로 갖지 않는다
        if target['role'] == 'leader' and not store.is_under(dest, target['unit_id']):
            fields['role'] = 'member'
        updated = guard(store.update_user, member_id, fields)
        item = positions.items.get(member_id)
        if item:
            positions.version += 1
            item.update(unit_id=updated['unit_id'], role=updated['role'], v=positions.version)
        hub.notify()
        return {'success': True, 'approved': True, 'member': public_user(updated)}

    @app.delete('/api/team/members/{member_id}')
    async def remove_team_member(member_id: str, user: dict = Depends(current_user)):
        manageable(user, member_id)
        store.delete_user(member_id)
        positions.remove(member_id)
        hub.notify()
        return {'success': True, 'id': member_id}

    @app.post('/api/team/members/{member_id}/revoke')
    async def revoke_member(member_id: str, user: dict = Depends(current_user)):
        """단말 분실: 그 팀원의 발급된 토큰을 모두 무효로 한다 (접속 중이면 30초 안에 끊긴다)."""
        target = manageable(user, member_id)
        store.revoke_tokens(target['username'])
        return {'success': True}

    # ── 사용자 교신망 (비밀번호 필수) ──
    def net_or_404(net_id: str) -> dict:
        net = store.get_net(net_id)
        if not net:
            raise HTTPException(404, '없는 교신망입니다')
        return net

    @app.get('/api/nets')
    async def list_nets(user: dict = Depends(current_user)):
        return {'nets': store.list_nets(user)}

    @app.post('/api/nets')
    async def create_net(body: NetBody, user: dict = Depends(current_user)):
        pw_hash = await asyncio.to_thread(auth.hash_password, body.password)
        net = guard(store.create_net, user, body.name, pw_hash)
        return {'id': net['id'], 'name': net['name']}

    @app.post('/api/nets/{net_id}/join')
    async def join_net(net_id: str, body: NetJoinBody, request: Request, user: dict = Depends(current_user)):
        net = net_or_404(net_id)
        key = ('net-join', net_id, user['id'], request.client.host if request.client else '')
        wait = throttle.locked_for(key)
        if wait:
            raise HTTPException(429, f'비밀번호를 여러 번 틀렸습니다. {int(wait) + 1}초 뒤 다시 시도하세요')
        if not await asyncio.to_thread(auth.verify_password, body.password, net['password_hash']):
            throttle.failed(key)
            raise HTTPException(403, '교신망 비밀번호가 맞지 않습니다')
        throttle.succeeded(key)
        guard(store.add_net_member, user, net_id, user['id'])
        hub.notify()
        return {'success': True}

    @app.get('/api/nets/{net_id}/members')
    async def list_net_members(net_id: str, user: dict = Depends(current_user)):
        net_or_404(net_id)
        if not (store.is_net_member(net_id, user['id']) or user['role'] == 'admin'):
            raise HTTPException(403, '참가한 망만 볼 수 있습니다')
        return {'members': store.net_members(net_id)}

    @app.get('/api/nets/{net_id}/history')
    async def net_history(net_id: str, user: dict = Depends(current_user)):
        net_or_404(net_id)
        if not store.is_net_member(net_id, user['id']):
            raise HTTPException(403, '참가한 망만 볼 수 있습니다')
        return {'items': store.net_history(net_id)}

    @app.post('/api/nets/{net_id}/members')
    async def add_net_member(net_id: str, body: NetMemberBody, user: dict = Depends(current_user)):
        net = net_or_404(net_id)
        if not store.can_manage_net(user, net):
            raise HTTPException(403, '망 관리자만 사용자를 추가할 수 있습니다')
        guard(store.add_net_member, user, net_id, body.user_id)
        hub.notify()
        return {'success': True}

    @app.delete('/api/nets/{net_id}/members/{member_id}')
    async def remove_net_member(net_id: str, member_id: str, user: dict = Depends(current_user)):
        net_or_404(net_id)
        guard(store.remove_net_member, user, net_id, member_id)
        hub.notify()
        return {'success': True}

    @app.delete('/api/nets/{net_id}')
    async def delete_net(net_id: str, user: dict = Depends(current_user)):
        net_or_404(net_id)
        removed = guard(store.delete_net, user, net_id)
        hub.notify()
        return {'success': True, 'removed_messages': removed}

    @app.get('/api/units')
    async def units(user: dict = Depends(current_user)):
        """내 제대 계통(위로)과 하위·형제 제대, 그리고 전체 편성(팀 화면의 트리용)."""
        chain = store.unit_chain(user['unit_id'])
        return {'chain': [public_unit(u) for u in chain],
                'children': [public_unit(u) for u in store.children(user['unit_id'])],
                'siblings': [public_unit(u) for u in store.children(chain[0]['parent_id'])
                             if u['id'] != user['unit_id']] if chain and chain[0]['parent_id'] else [],
                'all': [public_unit(u) for u in store.list_units()],
                'echelons': ECHELON_KO}

    # ── 제대 편성 (지휘자는 자기 제대 아래에만, 최상위 제대는 관리자만) ──
    @app.post('/api/units')
    async def add_unit(body: AddUnitBody, user: dict = Depends(current_user)):
        name = body.name.strip()
        if not name:
            raise HTTPException(400, '제대 이름을 넣으세요')
        if body.parent_id:
            if not store.get_unit(body.parent_id):
                raise HTTPException(400, '없는 상위 제대입니다')
            if not store.can_command(user, body.parent_id):
                raise HTTPException(403, '자기 제대와 그 아래에만 제대를 둘 수 있습니다')
        elif user['role'] != 'admin':
            raise HTTPException(403, '최상위 제대는 관리자만 만들 수 있습니다')
        unit = guard(store.add_unit, f'U{uuid.uuid4().hex[:8].upper()}', name, body.echelon, body.parent_id,
                     body.callsign.strip() if body.callsign and body.callsign.strip() else None)
        return {'success': True, 'unit': public_unit(unit)}

    @app.patch('/api/units/{unit_id}')
    async def edit_unit(unit_id: str, body: EditUnitBody, user: dict = Depends(current_user)):
        """제대 고치기: 이름·규모·호출부호·상위 제대. 내 제대는 이름·호출부호만 (관리자는 전부)."""
        unit = store.get_unit(unit_id)
        if not unit:
            raise HTTPException(404, '없는 제대입니다')
        if not store.can_command(user, unit_id):
            raise HTTPException(403, '이 제대를 고칠 권한이 없습니다')
        fields = body.model_dump(exclude_unset=True)
        for key in ('name', 'echelon'):
            if fields.get(key) is None:
                fields.pop(key, None)
        if 'parent_id' in fields and (fields['parent_id'] or None) != unit['parent_id']:
            new_parent = fields['parent_id'] or None
            if user['role'] != 'admin':
                if unit_id == user['unit_id']:
                    raise HTTPException(403, '내 제대의 상위 제대는 관리자만 바꿀 수 있습니다')
                if not new_parent or not store.can_command(user, new_parent):
                    raise HTTPException(403, '자기 제대와 그 아래로만 옮길 수 있습니다')
        else:
            fields.pop('parent_id', None)
        updated = guard(store.update_unit, unit_id, fields)
        hub.notify()
        return {'success': True, 'unit': public_unit(updated)}

    @app.delete('/api/units/{unit_id}')
    async def remove_unit(unit_id: str, move_to: str | None = None, user: dict = Depends(current_user)):
        unit = store.get_unit(unit_id)
        if not unit:
            raise HTTPException(404, '없는 제대입니다')
        if unit_id == user['unit_id'] or not store.can_command(user, unit_id):
            raise HTTPException(403, '이 제대를 지울 권한이 없습니다')
        if not unit['parent_id'] and user['role'] != 'admin':
            raise HTTPException(403, '최상위 제대는 관리자만 지울 수 있습니다')
        if move_to and not store.can_command(user, move_to):
            raise HTTPException(403, '팀원을 그 제대로 옮길 권한이 없습니다')
        moved = guard(store.delete_unit, unit_id, move_to)
        # 상위 제대로 옮겨진 팀원의 위치 표시도 새 소속으로 맞춘다
        for item in positions.items.values():
            if item['unit_id'] == unit_id and moved['moved_to']:
                positions.version += 1
                item['unit_id'], item['v'] = moved['moved_to'], positions.version
        hub.notify()
        return {'success': True, 'id': unit_id, **moved}

    # ── ATHENA 읽기 전용 중계 ──
    read_cache: dict[str, tuple[float, object]] = {}
    direct_read = {
        '/api/v1/environment': 'get_environment', '/api/v1/orders': 'get_orders',
        '/api/v1/incidents': 'get_incidents', '/api/v1/vtc/rooms': 'get_channels',
    }

    async def athena_get(path: str):
        hit = read_cache.get(path)
        if hit and time.monotonic() - hit[0] < ATHENA_READ_TTL_S:
            return hit[1]
        try:
            res = await app.state.http.get(settings.athena_url + path)
            if res.status_code == 200:
                data = res.json()
                read_cache[path] = (time.monotonic(), data)
                return data
        except Exception:
            pass
        # 본체에 닿지 않으면 ATHENA v4 를 직접 읽는다
        if direct and direct.is_available:
            if path in direct_read:
                data = await asyncio.to_thread(getattr(direct, direct_read[path]))
                read_cache[path] = (time.monotonic(), data)
                return data
            if path.startswith('/api/v1/vtc/history/'):
                return await asyncio.to_thread(direct.get_channel_history, path.rsplit('/', 1)[1])
            if path == '/api/v1/symbols':
                return {'symbols': []}
        raise HTTPException(503, 'ATHENA 본체에 연결할 수 없습니다')

    @app.get('/api/athena/{name}')
    async def athena_read(name: str, user: dict = Depends(current_user)):
        if name not in ATHENA_READ:
            raise HTTPException(404, '제공하지 않는 정보')
        return await athena_get(ATHENA_READ[name])

    @app.get('/api/athena/channels/{room_id}/history')
    async def channel_history(room_id: str, user: dict = Depends(current_user)):
        if not room_id.replace('_', '').isalnum() or len(room_id) > 64:
            raise HTTPException(404, '없는 채널')
        return await athena_get(f'/api/v1/vtc/history/{room_id}')

    # ── 기상 (Open-Meteo 직접 조회, ATHENA 를 거치지 않는다) ──
    # 외부 인터넷 호출은 MOBILE_ALLOW_EXTERNAL_APIS=1 로 명시 허용한 경우에만 한다 (기본 폐쇄망/OPSEC).
    wx = Weather(allow_external=settings.allow_external_apis)

    async def my_weather(user: dict, fix: dict | None = None) -> tuple[str, dict] | None:
        """기준 위치: 단말이 준 위치 → 마지막 위치 보고 → 소속 작전구역 중심"""
        name = '내 위치'
        if not fix:
            fix = positions.items.get(user['id'])
        if not fix:
            ao = store.effective_ao(user['unit_id'])
            if not ao:
                return None
            fix, name = ao, '작전구역 중심'
        return name, await wx.get(app.state.http, fix['lat'], fix['lon'])

    @app.get('/api/weather')
    async def weather(user: dict = Depends(current_user)):
        got = await my_weather(user)
        if not got:
            raise HTTPException(404, '기준 위치가 없습니다. 위치 공유를 켜거나 작전구역을 정하세요')
        name, env = got
        return {'observed': env.get('observed'), 'source': 'Open-Meteo',
                'points': [{'id': 'own', 'name': name, 'kind': 'own', 'env': env}]}

    # ── 공공 CCTV (ITS 직접 조회). 영상은 단말이 ITS 영상 서버에서 직접 받는다 ──
    cams = Cctv(settings.its_api_key, allow_external=settings.allow_external_apis)

    @app.get('/api/cctv')
    async def cctv_list(bbox: str, user: dict = Depends(current_user)):
        try:
            w, s, e, n = (float(v) for v in bbox.split(','))
        except ValueError:
            raise HTTPException(400, 'bbox 는 서,남,동,북 숫자 4개입니다')
        if not (w < e and s < n):
            raise HTTPException(400, 'bbox 범위가 올바르지 않습니다')
        return await cams.get(app.state.http, (w, s, e, n))

    # ── AI 참모 (상황 확인 보조) — 사용자가 볼 수 있는 자료만, ATHENA 명령·무장 권고 경로는 거치지 않는다 ──
    ai_gate = copilot.Gate()

    async def make_brief(user: dict, fix: dict | None = None) -> dict:
        got = await my_weather(user, fix)
        objects = store.visible_live_objects(user, ('task', 'request', 'sos', 'contact'))
        unit_name = lambda uid: (store.get_unit(uid) or {}).get('name') or '소속 미상'
        return copilot.build_brief(user, now=time.time(), targets=book.view(store.effective_ao(user['unit_id'])),
                                   positions=positions.items, objects=objects, env=got[1] if got else None,
                                   link=upstream.status(), unit_name=unit_name, my_fix=fix)

    @app.get('/api/ai/brief')
    async def ai_brief(user: dict = Depends(current_user)):
        b = await make_brief(user)
        return {'brief': b, 'refs': copilot.refs(b), 'ai': bool(settings.ollama_url)}

    @app.post('/api/ai/ask')
    async def ai_ask(body: AskBody, user: dict = Depends(current_user)):
        fix = {'lat': body.lat, 'lon': body.lon, 'accuracy': body.accuracy} if body.lat is not None and body.lon is not None else None
        b = await make_brief(user, fix)
        all_refs = copilot.refs(b)
        out = {'question': body.question, 'brief': b, 'answer': None, 'refs': [], 'model': settings.ai_model, 'error': None}
        if not settings.ollama_url:
            out['error'] = 'AI 서버가 설정되지 않았습니다. 상황 요약만 제공합니다'
            return out
        if not ai_gate.enter(user['id']):
            raise HTTPException(429, 'AI 참모가 다른 질문을 처리 중입니다. 잠시 뒤 다시 물어 주세요')
        try:
            answer = await copilot.ask_llm(app.state.http, settings.ollama_url, settings.ai_model,
                                           body.question.strip(), copilot.brief_text(b), settings.ai_timeout_s)
            out['answer'], out['refs'] = answer, copilot.cited(answer, all_refs)
        except copilot.LLMError as e:
            log.warning('AI 참모 실패: %s', e)
            out['error'] = f'{e}. 상황 요약만 제공합니다'
        finally:
            ai_gate.leave(user['id'])
        return out

    # ── 지도 타일 (ATHENA tile_server 중계 + 디스크 캐시 + MBTiles 직접 폴백) ──
    @app.get('/glyphs/{fontstack}/{rng}.pbf')
    async def glyphs(fontstack: str, rng: str):
        """지도 글꼴(glyph) 자리. 지명은 앱에 든 글꼴(font-faces)로 단말이 직접 그리므로 빈 묶음을 준다.
        (스타일 규칙상 glyphs 주소가 있어야 글자 층을 쓸 수 있다.) 인증 없이 — 자료가 없는 고정 응답."""
        return Response(b'', media_type='application/x-protobuf', headers={'Cache-Control': 'public, max-age=86400'})

    @app.get('/tiles/dem/{z}/{x}/{y}')
    async def dem_tile(z: int, x: int, y: int, user: dict = Depends(current_user)):
        """3D 지형 고도 타일 (Terrarium PNG, 육지만). ATHENA GEBCO 격자로 만들어 디스크에 둔다."""
        if not (0 <= z <= DEM_MAX_ZOOM) or not (0 <= x < 2 ** z and 0 <= y < 2 ** z):
            raise HTTPException(404, '없는 타일')
        headers = {'Cache-Control': 'private, max-age=2592000'}
        path = settings.tile_cache_dir / 'dem2' / str(z) / str(x) / f'{y}.png'
        if path.exists():
            return Response(path.read_bytes(), media_type='image/png', headers=headers)
        if not dem.available:
            raise HTTPException(503, f'지형 고도 자료가 없습니다 ({settings.dem_dir})')
        data = await asyncio.to_thread(dem.tile_png, z, x, y)
        _write(path, data)
        return Response(data, media_type='image/png', headers=headers)

    @app.get('/tiles/bld/{z}/{x}/{y}')
    async def bld_tile(z: int, x: int, y: int, user: dict = Depends(current_user)):
        """3D 건물 타일 (국가 건물 자료, 단계 14 만). 자료가 없거나 건물이 없는 칸은 204."""
        if z != BLD_ZOOM or not (0 <= x < 2 ** z and 0 <= y < 2 ** z):
            raise HTTPException(404, '없는 타일')
        if not bld.available:  # 자료가 없어서 빈 것은 단말에 남기지 않는다 (나중에 자료를 넣으면 바로 보이게)
            return Response(status_code=204, headers={'Cache-Control': 'no-store'})
        headers = {'Cache-Control': 'private, max-age=2592000'}
        data = await asyncio.to_thread(bld.tile, z, x, y)
        if not data:
            return Response(status_code=204, headers=headers)
        return Response(_plain_tile(data), media_type='application/x-protobuf', headers=headers)

    @app.get('/tiles/{source}/{z}/{x}/{y}')
    async def tile(source: str, z: int, x: int, y: int, request: Request, user: dict = Depends(current_user)):
        if source not in TILE_SOURCES or not (0 <= z <= TILE_MAX_ZOOM) or not (0 <= x < 2 ** z and 0 <= y < 2 ** z):
            raise HTTPException(404, '없는 타일')
        athena_src, ext, media = TILE_SOURCES[source]
        path = settings.tile_cache_dir / source / str(z) / str(x) / f'{y}.{ext}'
        empty = path.with_suffix('.empty')
        headers = {'Cache-Control': 'private, max-age=604800'}
        if empty.exists():
            return Response(status_code=204, headers=headers)
        if path.exists():
            return Response(_plain_tile(path.read_bytes()), media_type=media, headers=headers)
        try:
            upstream_res = await request.app.state.http.get(
                f'{settings.athena_url}/tile_server', params={'src': athena_src, 'z': z, 'x': x, 'y': y})
            if upstream_res.status_code == 204:
                _write(empty, b'')
                return Response(status_code=204, headers=headers)
            if upstream_res.status_code == 200:
                data = _plain_tile(upstream_res.content)
                _write(path, data)
                return Response(data, media_type=media, headers=headers)
        except httpx.HTTPError:
            pass
        if direct and direct.is_available:
            data, tile_media = await asyncio.to_thread(direct.get_tile, source, z, x, y)
            if data:
                data = _plain_tile(data)
                _write(path, data)
                return Response(data, media_type=tile_media or media, headers=headers)
            _write(empty, b'')
            return Response(status_code=204, headers=headers)
        raise HTTPException(503, 'ATHENA 지도 서버에 연결할 수 없습니다')

    # ── 실시간 (WebSocket) ──
    @app.websocket('/ws')
    async def ws_endpoint(ws: WebSocket):
        await ws.accept()
        try:
            first = await asyncio.wait_for(ws.receive_json(), timeout=AUTH_TIMEOUT_S)
        except (asyncio.TimeoutError, WebSocketDisconnect, ValueError, KeyError):
            await _close(ws, 4401)
            return
        user = authenticate(first.get('token')) if isinstance(first, dict) and first.get('op') == 'auth' else None
        if not user:
            await _close(ws, 4401)
            return

        profiles = settings.profiles
        session = {'profile': first.get('profile') if first.get('profile') in profiles else 'lte',
                   'resync': True, 'wake': asyncio.Event(),
                   # 팀 공유는 단말이 sync 를 보낸 뒤부터 (단말이 가진 마지막 seq 를 알아야 한다)
                   'obj_seq': None, 'pos_v': 0, 'user': user}
        hub.events.add(session['wake'])
        # 관리자 대시보드 상황도는 작전구역과 상관없이 ATHENA 표적 전부를 받는다 (관리자 계정만). 단말은 작전구역 안만.
        ao = None if first.get('all') and user['role'] == 'admin' else store.effective_ao(user['unit_id'])
        await ws.send_json({'op': 'hello', **session_info(user), 'profile': session['profile'],
                            'profiles': profiles})
        session_id = uuid.uuid4().hex
        session['ptt_q'] = deque()
        session['pong_q'] = deque()  # {"op":"ping"} 헬스체크 응답 (송신 루프만 쓴다)
        ptt.bind(session_id, session, session['ptt_q'], session['wake'])
        reader = asyncio.create_task(_read_loop(ws, session, profiles, positions, hub, ptt, session_id))
        sent: dict = {}
        seq = 0
        status_version = -1
        uav_version = 0  # 드론을 띄운 적이 없으면 보내지 않는다
        checked_at = time.monotonic()
        last_target_push = 0.0
        try:
            while not reader.done():
                # wake 를 먼저 지워 두면 아래 송신 중에 들어온 신호가 유실되지 않는다
                session['wake'].clear()
                ptt.tick()
                while session['ptt_q']:
                    await ws.send_json(session['ptt_q'].popleft())
                while session['pong_q']:
                    await ws.send_json(session['pong_q'].popleft())
                now = time.monotonic()
                # 표적은 프로파일 간격으로 묶어 보낸다 (팀 공유 알림에 깨어나도 표적은 간격을 지킨다)
                if session['resync']:
                    session['resync'] = False
                    sent = book.view(ao)
                    seq += 1
                    last_target_push = now
                    await ws.send_json({'op': 'snapshot', 'seq': seq, 'targets': list(sent.values())})
                elif now - last_target_push >= profiles[session['profile']] * 0.9:
                    last_target_push = now
                    current = book.view(ao)
                    updates, removed = diff(sent, current)
                    if updates or removed:
                        seq += 1
                        await ws.send_json({'op': 'delta', 'seq': seq, 'upd': updates, 'rm': removed})
                        sent = apply(sent, updates, removed)
                if upstream.status_version != status_version:
                    status_version = upstream.status_version
                    await ws.send_json({'op': 'status', 'athena': upstream.status(), 'profile': session['profile']})
                if uav.version + apollo.version != uav_version:
                    uav_version = uav.version + apollo.version
                    await ws.send_json({'op': 'uav', 'list': drones()})
                if session['obj_seq'] is not None:
                    while session['obj_seq'] < store.max_seq():
                        items, last, more = store.objects_since(session['user'], session['obj_seq'])
                        session['obj_seq'] = last
                        if items or not more:
                            await ws.send_json({'op': 'objs', 'items': items, 'seq': last, 'more': more})
                        if not more:
                            break
                    changed = positions.since(session['pos_v'])
                    if changed:
                        session['pos_v'] = max(p['v'] for p in changed)
                        await ws.send_json({'op': 'pos', 'list': changed})
                if now - checked_at > USER_RECHECK_S:
                    checked_at = now
                    fresh = authenticate(first.get('token'))
                    if not fresh:
                        await _close(ws, 4401)  # 토큰 만료·폐기·계정 정지
                        return
                    session['user'] = fresh
                try:
                    await asyncio.wait_for(session['wake'].wait(),
                                           timeout=ptt.wait_timeout(profiles[session['profile']]))
                    await asyncio.sleep(WAKE_BATCH_S)
                except asyncio.TimeoutError:
                    pass
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            hub.events.discard(session['wake'])
            ptt.unbind(session_id)
            reader.cancel()

    app.state.settings_dir = settings.data_dir
    admin_api.register(app, store, book, hub.notify, current_user, signer, settings.data_dir)

    if Path(settings.app_dist).is_dir():
        app.mount('/', StaticFiles(directory=settings.app_dist, html=True), name='app')

    return app


async def _read_loop(ws: WebSocket, session: dict, profiles: dict, positions: Positions, hub: Hub, ptt: PttManager,
                     session_id: str) -> None:
    """단말이 보내는 제어 메시지. 쓰기는 송신 루프만 한다 (동시 송신 방지)."""
    try:
        while True:
            msg = await ws.receive_json()
            if not isinstance(msg, dict):
                continue
            op = msg.get('op')
            if op == 'profile' and msg.get('value') in profiles:
                session['profile'] = msg['value']
                session['wake'].set()
            elif op == 'ping':
                # LTE 헬스체크 (설계 4.1): {"op":"ping","t":...} → {"op":"pong","t":...}
                session['pong_q'].append({'op': 'pong', 't': msg.get('t')})
                session['wake'].set()
            elif op == 'resync':
                session['resync'] = True
                session['wake'].set()
            elif op == 'sync':
                try:
                    session['obj_seq'] = max(0, int(msg.get('since') or 0))
                except (TypeError, ValueError):
                    session['obj_seq'] = 0
                session['pos_v'] = 0
                session['wake'].set()
            elif op == 'pos':
                try:
                    body = PositionBody(**{k: msg.get(k) for k in PositionBody.model_fields})
                except Exception:
                    continue
                if positions.update(session['user'], body.model_dump()):
                    hub.notify()
            elif op in ('ptt_start', 'ptt_audio', 'ptt_stop', 'ptt_sync'):
                try:
                    ptt.handle(session_id, msg)
                except Exception:
                    log.exception('ptt 처리 실패')
    except (WebSocketDisconnect, ValueError, KeyError, RuntimeError):
        pass
    finally:
        session['wake'].set()


async def _close(ws: WebSocket, code: int) -> None:
    try:
        await ws.close(code=code)
    except RuntimeError:
        pass


GZIP_MAGIC = bytes((0x1F, 0x8B))


def _plain_tile(data: bytes) -> bytes:
    """MBTiles 벡터 타일은 gzip 으로 들어 있다. 그대로 보내면 GZipMiddleware 가 한 번 더 감싸
    브라우저가 한 겹만 풀고 maplibre 가 해석하지 못한다. 미리 풀어 둔다."""
    try:
        while data[:2] == GZIP_MAGIC:
            data = gzip.decompress(data)
    except (OSError, EOFError, zlib.error):
        pass
    return data


def _write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.tmp')
    tmp.write_bytes(data)
    tmp.replace(path)
