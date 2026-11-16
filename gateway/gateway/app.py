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
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import Depends, FastAPI, File, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import auth, copilot
from .config import Settings
from .dem import Dem, MAX_ZOOM as DEM_MAX_ZOOM
from .direct import DirectProvider
from .store import ECHELON_KO, ROLES, Forbidden, Store, StoreError, public_unit, public_user
from .multicast import ConfigError, Multicast
from .targets import TargetBook, apply, diff
from .upstream import Upstream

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
POSITION_MIN_INTERVAL_S = 1.0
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
    heading: float | None = None
    speed: float | None = None
    symbol: str | None = Field(default=None, max_length=40)
    state: str | None = Field(default=None, max_length=16)


class ObjectBody(BaseModel):
    kind: str
    scope: str = 'all'
    data: dict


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
    password: str = Field(min_length=4, max_length=64)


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

    def __init__(self, store: Store):
        self.store = store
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
        item = self._set(user, pos, now)
        if self.on_update:
            self.on_update(item)
        return True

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
    store = store or Store(settings.data_dir / 'mobile.db')
    signer = auth.TokenSigner(auth.load_secret(settings.data_dir / 'secret.key'), settings.token_ttl_s)
    throttle = auth.LoginThrottle()
    book = TargetBook()
    direct = DirectProvider() if start_upstream else None
    upstream = Upstream(settings.athena_ws_url, settings.athena_verify_tls, book, direct=direct)
    hub = Hub()
    positions = Positions(store)
    mcast = Multicast(settings.data_dir / 'multicast.json', upstream,
                      contacts=lambda: store.live_objects('contact', 'all') + store.live_objects('marker', 'all'), positions=lambda: list(positions.items.values()),
                      removed=store.removed_mobile_targets, is_own=_own_mobile_id(store))
    positions.on_update = mcast.position_changed
    files_dir = settings.data_dir / 'files'
    files_dir.mkdir(parents=True, exist_ok=True)
    dem = Dem(settings.dem_dir)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.http = httpx.AsyncClient(verify=settings.athena_verify_tls, timeout=5.0)
        task = asyncio.create_task(upstream.run()) if start_upstream else None
        await mcast.start()
        try:
            yield
        finally:
            mcast.stop()
            if task:
                task.cancel()
            await app.state.http.aclose()

    app = FastAPI(title='ATHENA Mobile Gateway', lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.store, app.state.book, app.state.upstream, app.state.signer = store, book, upstream, signer
    app.state.hub, app.state.positions, app.state.mcast = hub, positions, mcast
    app.add_middleware(GZipMiddleware, minimum_size=512)

    @app.middleware('http')
    async def security_headers(request: Request, call_next):
        response = await call_next(request)
        response.headers.setdefault('X-Content-Type-Options', 'nosniff')
        response.headers.setdefault('Referrer-Policy', 'no-referrer')
        return response

    def authenticate(token) -> dict | None:
        payload = signer.verify(token)
        if not payload:
            return None
        user = store.get_user(payload.get('sub', ''))
        if not user or not user['active'] or user['token_version'] != payload.get('ver'):
            return None
        return user

    def current_user(request: Request) -> dict:
        header = request.headers.get('authorization', '')
        token = header[7:] if header.lower().startswith('bearer ') else ''
        if not token:
            token = request.query_params.get('token', '') or request.cookies.get('token', '')
        user = authenticate(token)
        if not user:
            raise HTTPException(401, '로그인이 필요합니다')
        return user

    def session_info(user: dict) -> dict:
        return {'user': public_user(user), 'unit': public_unit(store.get_unit(user['unit_id'])),
                'ao': store.effective_ao(user['unit_id'])}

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
        return {'token': signer.issue(user['id'], user['token_version']),
                'expires_in': settings.token_ttl_s, **session_info(user)}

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

    @app.get('/api/targets')
    async def targets(user: dict = Depends(current_user)):
        return list(book.view(store.effective_ao(user['unit_id'])).values())

    # ── 팀 위치 (PLI) ──
    @app.post('/api/me/pos')
    async def report_position(body: PositionBody, user: dict = Depends(current_user)):
        if positions.update(user, body.model_dump()):
            hub.notify()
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
            mcast.object_changed(obj)
        return obj

    @app.delete('/api/objects/{obj_id}')
    async def delete_object(obj_id: str, user: dict = Depends(current_user)):
        obj = guard(store.delete_object, user, obj_id)
        if obj is None:
            return {'success': True, 'id': obj_id}  # 이미 없으면 성공 (재전송)
        hub.notify()
        mcast.object_changed(obj)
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
        } for u in store.list_users()]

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
    async def join_net(net_id: str, body: NetJoinBody, user: dict = Depends(current_user)):
        net = net_or_404(net_id)
        if not await asyncio.to_thread(auth.verify_password, body.password, net['password_hash']):
            raise HTTPException(403, '교신망 비밀번호가 맞지 않습니다')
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

    # ── AI 참모 (상황 확인 보조) — 사용자가 볼 수 있는 자료만, ATHENA 명령·무장 권고 경로는 거치지 않는다 ──
    ai_gate = copilot.Gate()

    async def make_brief(user: dict, fix: dict | None = None) -> dict:
        try:
            envs = await athena_get(ATHENA_READ['environment'])
        except HTTPException:
            envs = None
        pts = (envs.get('points') or []) if isinstance(envs, dict) else []
        own = next((pt for pt in pts if pt.get('kind') == 'own'), pts[0] if pts else None)
        objects = store.visible_live_objects(user, ('task', 'request', 'sos', 'contact'))
        unit_name = lambda uid: (store.get_unit(uid) or {}).get('name') or '소속 미상'
        return copilot.build_brief(user, now=time.time(), targets=book.view(store.effective_ao(user['unit_id'])),
                                   positions=positions.items, objects=objects, env=(own or {}).get('env'),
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
    @app.get('/tiles/dem/{z}/{x}/{y}')
    async def dem_tile(z: int, x: int, y: int, user: dict = Depends(current_user)):
        """3D 지형 고도 타일 (Terrarium PNG, 육지만). ATHENA GEBCO 격자로 만들어 디스크에 둔다."""
        if not (0 <= z <= DEM_MAX_ZOOM) or not (0 <= x < 2 ** z and 0 <= y < 2 ** z):
            raise HTTPException(404, '없는 타일')
        headers = {'Cache-Control': 'private, max-age=2592000'}
        path = settings.tile_cache_dir / 'dem1' / str(z) / str(x) / f'{y}.png'
        if path.exists():
            return Response(path.read_bytes(), media_type='image/png', headers=headers)
        if not dem.available:
            raise HTTPException(503, f'지형 고도 자료가 없습니다 ({settings.dem_dir})')
        data = await asyncio.to_thread(dem.tile_png, z, x, y)
        _write(path, data)
        return Response(data, media_type='image/png', headers=headers)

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
        ao = store.effective_ao(user['unit_id'])
        await ws.send_json({'op': 'hello', **session_info(user), 'profile': session['profile'],
                            'profiles': profiles})
        reader = asyncio.create_task(_read_loop(ws, session, profiles, positions, hub))
        sent: dict = {}
        seq = 0
        status_version = -1
        checked_at = time.monotonic()
        last_target_push = 0.0
        try:
            while not reader.done():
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
                session['wake'].clear()
                try:
                    await asyncio.wait_for(session['wake'].wait(), timeout=profiles[session['profile']])
                except asyncio.TimeoutError:
                    pass
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            hub.events.discard(session['wake'])
            reader.cancel()

    if Path(settings.app_dist).is_dir():
        app.mount('/', StaticFiles(directory=settings.app_dist, html=True), name='app')

    return app


async def _read_loop(ws: WebSocket, session: dict, profiles: dict, positions: Positions, hub: Hub) -> None:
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
