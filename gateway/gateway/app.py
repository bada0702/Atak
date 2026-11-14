"""모바일 게이트웨이 HTTP·WebSocket 서버."""
import asyncio
import logging
import os
import shutil
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import auth
from .config import Settings
from .direct import DirectProvider
from .store import Store, public_unit, public_user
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
# 사용자가 없을 때도 같은 시간이 걸리도록 비교에 쓰는 해시 (계정 존재 여부 노출 방지)
_DUMMY_HASH = auth.hash_password('dummy-password-for-timing')


class LoginBody(BaseModel):
    username: str
    password: str


class GpsReportBody(BaseModel):
    lat: float
    lon: float
    heading: float | None = None
    speed: float | None = None
    altitude: float | None = None
    accuracy: float | None = None


class CreateTargetBody(BaseModel):
    name: str = '적 미식별 접촉'
    type: str = 'ship'
    status: str = 'enemy'
    latitude: float
    longitude: float
    speed: float = 0.0
    heading: float = 0.0
    ship_class: str = ''
    weapons: str = ''
    notes: str = ''


class AddMemberBody(BaseModel):
    username: str
    display_name: str
    callsign: str | None = None
    unit_id: str | None = None
    role: str = 'member'
    password: str = 'admin'


async def handle_gps_update(user: dict, data: dict, app: FastAPI, settings: Settings) -> dict:
    store: Store = app.state.store
    book: TargetBook = app.state.book
    direct: DirectProvider = app.state.direct

    try:
        lat = float(data.get('lat') or data.get('latitude') or 0.0)
        lon = float(data.get('lon') or data.get('longitude') or 0.0)
    except (ValueError, TypeError):
        lat, lon = 0.0, 0.0

    if lat == 0.0 or lon == 0.0:
        return {'success': False, 'error': 'Invalid coordinates'}

    speed_ms = data.get('speed')
    # speed: m/s -> knots (1 m/s = 1.94384 knots)
    speed_knots = round(float(speed_ms) * 1.94384, 1) if speed_ms is not None else 0.0
    heading = round(float(data.get('heading') or 0.0), 1)
    altitude = float(data.get('altitude') or 0.0)

    unit = store.get_unit(user.get('unit_id', ''))
    unit_callsign = unit.get('callsign') if unit else None
    user_callsign = user.get('callsign') or unit_callsign or f"M-{user['username'][:4].upper()}"
    display_name = user.get('display_name') or user['username']

    target_id = f"mob-{user['username']}"
    target_name = f"{display_name} (모바일 GPS)"

    from datetime import datetime
    now_iso = datetime.now().isoformat(timespec='seconds')

    target = {
        'id': target_id,
        'tn': user_callsign,
        'name': target_name,
        'type': 'land',  # ★ 사용자 요구: 육상표적으로 인식
        'status': 'friendly',  # 아군
        'latitude': lat,
        'longitude': lon,
        'altitude': altitude,
        'speed': speed_knots,
        'heading': heading,
        'source_type': 'mobile_gps',
        'symbol': 'land',
        'ship_class': '지상 기동/ATAK 단말',
        'weapons': '개인화기(K2C1), 전술무전기(PRC-999K)',
        'crew': '1명 (단말 운용자)',
        'action_plan': '실시간 모바일 GPS 지상 위치 수신 중 · 아군 식별 유지',
        'last_update': now_iso,
    }

    # 1. 게이트웨이 TargetBook 에 등록/갱신 (연결된 모바일 단말들에 실시간 delta 전송)
    book.upsert(target)

    # 2. ATHENA v4 본체(HTTP 5001)로 실시간 전송 (본체 실행 중일 때)
    if hasattr(app.state, 'http'):
        try:
            http_client: httpx.AsyncClient = app.state.http
            res = await http_client.put(
                f"{settings.athena_url}/targets/{target_id}",
                json=target,
                timeout=1.5,
            )
            if res.status_code == 404 or (res.status_code == 200 and not res.json().get('success')):
                await http_client.post(
                    f"{settings.athena_url}/targets",
                    json=target,
                    timeout=1.5,
                )
        except Exception:
            pass

    # 3. ATHENA v4 직접 연동 모드 (MySQL DB targets 테이블 직접 upsert)
    if direct and direct.is_available:
        try:
            await asyncio.to_thread(direct.upsert_target, target)
        except Exception as e:
            log.warning('direct.upsert_target 실패: %s', e)

    return {'success': True, 'target': target}


def create_app(settings: Settings, store: Store | None = None, start_upstream: bool = True) -> FastAPI:
    store = store or Store(settings.data_dir / 'mobile.db')
    signer = auth.TokenSigner(auth.load_secret(settings.data_dir / 'secret.key'), settings.token_ttl_s)
    throttle = auth.LoginThrottle()
    book = TargetBook()
    direct = DirectProvider()
    upstream = Upstream(settings.athena_ws_url, settings.athena_verify_tls, book, direct=direct)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.http = httpx.AsyncClient(verify=settings.athena_verify_tls, timeout=5.0)
        task = asyncio.create_task(upstream.run()) if start_upstream else None
        try:
            yield
        finally:
            if task:
                task.cancel()
            await app.state.http.aclose()

    app = FastAPI(title='ATHENA Mobile Gateway', lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.store, app.state.book, app.state.upstream, app.state.signer, app.state.direct = (
        store, book, upstream, signer, direct,
    )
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
        user = authenticate(token)
        if not user:
            raise HTTPException(401, '로그인이 필요합니다')
        return user

    def session_info(user: dict) -> dict:
        return {'user': public_user(user), 'unit': public_unit(store.get_unit(user['unit_id'])),
                'ao': store.effective_ao(user['unit_id'])}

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

    @app.post('/api/me/gps')
    async def report_gps(body: GpsReportBody, user: dict = Depends(current_user)):
        """스마트폰 GPS 위치를 육상 표적으로 등록 및 ATHENA 에 연동."""
        return await handle_gps_update(user, body.model_dump(), app, settings)

    # ── 상태·표적 ──
    @app.get('/api/status')
    async def status(user: dict = Depends(current_user)):
        return {'athena': upstream.status(), 'targets': len(book.view(store.effective_ao(user['unit_id'])))}

    @app.get('/api/targets')
    async def targets(user: dict = Depends(current_user)):
        return list(book.view(store.effective_ao(user['unit_id'])).values())

    # ── 표적 수동 등록 및 삭제 (ATAK 그리기 도구 연동) ──
    @app.post('/api/targets/manual')
    async def create_manual_target(body: CreateTargetBody, user: dict = Depends(current_user)):
        """지도에서 적 또는 관심 표적 수동 등록."""
        tid = f"E-{uuid.uuid4().hex[:6].upper()}"
        from datetime import datetime
        now_iso = datetime.now().isoformat(timespec='seconds')
        
        target = {
            'id': tid,
            'tn': f"E{tid.split('-')[1]}",
            'name': body.name or '적 미식별 접촉',
            'type': body.type or 'ship',
            'status': body.status or 'enemy',
            'latitude': body.latitude,
            'longitude': body.longitude,
            'speed': body.speed,
            'heading': body.heading,
            'altitude': 0.0,
            'source_type': 'manual',
            'symbol': body.type or 'ship',
            'ship_class': body.ship_class or ('초도급 고속정' if body.status == 'enemy' else '미식별 표적'),
            'weapons': body.weapons or ('85mm 함포, 37mm 쌍열포' if body.status == 'enemy' else '확인 불가'),
            'action_plan': body.notes or ('[권고] ROE-3 격파사격 / 차단기동' if body.status == 'enemy' else '식별 감시 유지'),
            'threat_score': 85 if body.status == 'enemy' else 50,
            'last_update': now_iso,
        }

        # 1. 게이트웨이 TargetBook 에 등록 (모든 모바일 단말에 실시간 delta)
        book.upsert(target)

        # 2. 본체로 전송
        if hasattr(app.state, 'http') and not settings.athena_url.endswith(':1'):
            try:
                await app.state.http.post(f"{settings.athena_url}/targets", json=target, timeout=1.0)
            except Exception:
                pass

        # 3. Direct DB에 등록
        if direct and direct.is_available:
            try:
                await asyncio.to_thread(direct.upsert_target, target)
            except Exception:
                pass

        return {'success': True, 'target': target}

    @app.delete('/api/targets/{target_id}')
    async def delete_target(target_id: str, user: dict = Depends(current_user)):
        """표적 격파/삭제 (지도에서 제거)."""
        # 1. 게이트웨이 TargetBook 에서 삭제
        book.delete(target_id)

        # 2. 본체에 삭제 요청
        if hasattr(app.state, 'http') and not settings.athena_url.endswith(':1'):
            try:
                await app.state.http.delete(f"{settings.athena_url}/targets/{target_id}", timeout=1.0)
            except Exception:
                pass

        # 3. Direct DB에서 삭제
        if direct and direct.is_available:
            try:
                await asyncio.to_thread(direct.delete_target, target_id)
            except Exception:
                pass

        return {'success': True, 'id': target_id}

    # ── 현장 미디어 보고 (사진/동영상 업로드 및 조회) ──
    uploads_dir = settings.data_dir / 'uploads'
    uploads_dir.mkdir(parents=True, exist_ok=True)
    app.mount('/uploads', StaticFiles(directory=uploads_dir), name='uploads')

    @app.get('/api/media')
    async def get_media_reports(limit: int = 50, user: dict = Depends(current_user)):
        """현장 사진/동영상 보고 목록 조회."""
        return store.list_media_reports(limit=limit)

    @app.post('/api/media/upload')
    async def upload_media_report(
        file: UploadFile = File(...),
        lat: float = Form(...),
        lon: float = Form(...),
        note: str = Form(''),
        media_type: str = Form('photo'),
        user: dict = Depends(current_user),
    ):
        """스마트폰 카메라로 촬영한 현장 사진/동영상 업로드."""
        ext = Path(file.filename or '').suffix.lower() or ('.mp4' if 'video' in media_type else '.jpg')
        fname = f"{uuid.uuid4().hex[:12]}{ext}"
        dest = uploads_dir / fname
        with dest.open('wb') as f:
            shutil.copyfileobj(file.file, f)

        url = f"/uploads/{fname}"
        rep = store.add_media_report(
            author_id=user['id'],
            author_name=user['display_name'],
            callsign=user.get('callsign'),
            media_type=media_type,
            filename=fname,
            url=url,
            lat=lat,
            lon=lon,
            note=note,
        )
        return {'success': True, 'report': rep}

    @app.delete('/api/media/{media_id}')
    async def delete_media_report_endpoint(media_id: str, user: dict = Depends(current_user)):
        """현장 미디어 보고 삭제."""
        rep = store.get_media_report(media_id)
        if rep:
            fpath = uploads_dir / rep['filename']
            if fpath.exists():
                try:
                    fpath.unlink()
                except Exception:
                    pass
        ok = store.delete_media_report(media_id)
        return {'success': ok}

    # ── 팀원 관리 (추가 / 삭제) ──
    @app.get('/api/team/members')
    async def list_team_members(user: dict = Depends(current_user)):
        """제대 팀원 전체 목록."""
        users = store.list_users()
        res = []
        for u in users:
            unit = store.get_unit(u['unit_id'])
            res.append({
                'id': u['id'],
                'username': u['username'],
                'display_name': u['display_name'],
                'callsign': u['callsign'],
                'unit_id': u['unit_id'],
                'unit_name': unit['name'] if unit else '-',
                'role': u['role'],
                'active': bool(u['active']),
            })
        return res

    @app.post('/api/team/members')
    async def add_team_member(body: AddMemberBody, user: dict = Depends(current_user)):
        """신규 팀원 등록."""
        unit_id = body.unit_id or user.get('unit_id', 'FLAG')
        if not store.get_unit(unit_id):
            units = store.list_units()
            unit_id = units[0]['id'] if units else 'FLAG'
        try:
            pw_hash = auth.hash_password(body.password)
            new_u = store.add_user(
                username=body.username.strip(),
                display_name=body.display_name.strip(),
                unit_id=unit_id,
                password_hash=pw_hash,
                callsign=body.callsign.strip() if body.callsign else None,
                role=body.role if body.role in ('member', 'leader') else 'member',
            )
            return {'success': True, 'member': public_user(new_u)}
        except Exception as e:
            raise HTTPException(400, f'팀원 등록 실패: {e}')

    @app.delete('/api/team/members/{member_id}')
    async def remove_team_member(member_id: str, user: dict = Depends(current_user)):
        """팀원 삭제."""
        if member_id == user['id']:
            raise HTTPException(400, '현재 로그인된 본인 계정은 삭제할 수 없습니다')
        ok = store.delete_user(member_id)
        if not ok:
            raise HTTPException(404, '팀원을 찾을 수 없습니다')
        return {'success': True, 'id': member_id}

    @app.get('/api/units')
    async def units(user: dict = Depends(current_user)):
        """내 제대 계통(위로)과 하위 제대 — 브리핑의 전력·통신망 구성에 쓴다."""
        chain = store.unit_chain(user['unit_id'])
        return {'chain': [public_unit(u) for u in chain],
                'children': [public_unit(u) for u in store.children(user['unit_id'])],
                'siblings': [public_unit(u) for u in store.children(chain[0]['parent_id'])
                             if u['id'] != user['unit_id']] if chain and chain[0]['parent_id'] else []}

    read_cache: dict[str, tuple[float, object]] = {}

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
        except (httpx.HTTPError, Exception):
            pass

        # 5001 본체 연결 불가 시 ATHENA v4 직접 연동으로 폴백
        if direct and direct.is_available:
            if path == '/api/v1/environment':
                data = await asyncio.to_thread(direct.get_environment)
                read_cache[path] = (time.monotonic(), data)
                return data
            elif path == '/api/v1/orders':
                data = await asyncio.to_thread(direct.get_orders)
                read_cache[path] = (time.monotonic(), data)
                return data
            elif path == '/api/v1/incidents':
                data = await asyncio.to_thread(direct.get_incidents)
                read_cache[path] = (time.monotonic(), data)
                return data
            elif path == '/api/v1/vtc/rooms':
                data = await asyncio.to_thread(direct.get_channels)
                read_cache[path] = (time.monotonic(), data)
                return data
            elif path == '/api/v1/symbols':
                return []

        raise HTTPException(503, 'ATHENA 본체에 연결할 수 없습니다')

    @app.get('/api/athena/{name}')
    async def athena_read(name: str, user: dict = Depends(current_user)):
        if name not in ATHENA_READ:
            raise HTTPException(404, '제공하지 않는 정보')
        return await athena_get(ATHENA_READ[name])

    class RadioMessageBody(BaseModel):
        channel_id: str
        message_text: str
        audio_url: str | None = None
        audio_duration: float = 0
        is_emergency: bool = False

    @app.post('/api/radio/messages')
    async def post_radio_message(body: RadioMessageBody, user: dict = Depends(current_user)):
        msg = store.add_radio_message(
            channel_id=body.channel_id,
            author_id=user['id'],
            author_name=user['display_name'],
            callsign=user.get('callsign'),
            message_text=body.message_text,
            audio_url=body.audio_url,
            audio_duration=body.audio_duration,
            is_emergency=body.is_emergency,
        )
        return {'success': True, 'message': msg}

    @app.post('/api/radio/upload_voice')
    async def upload_radio_voice(
        file: UploadFile = File(...),
        duration: float = Form(0),
        user: dict = Depends(current_user),
    ):
        ext = Path(file.filename or '').suffix.lower() or '.webm'
        fname = f"voice_{uuid.uuid4().hex[:12]}{ext}"
        dest = uploads_dir / fname
        with dest.open('wb') as f:
            shutil.copyfileobj(file.file, f)
        url = f"/uploads/{fname}"
        return {'success': True, 'url': url, 'duration': duration}

    @app.get('/api/athena/channels/{room_id}/history')
    async def channel_history(room_id: str, user: dict = Depends(current_user)):
        if not room_id.replace('_', '').isalnum() or len(room_id) > 64:
            raise HTTPException(404, '없는 채널')
        
        # 1. 로컬 무전 교신 기록
        local_msgs = store.list_radio_messages(room_id)
        res_list = [
            {
                'id': m['id'],
                'user_id': m['author_id'],
                'user_name': f"{m['callsign']} ({m['author_name']})" if m.get('callsign') else m['author_name'],
                'message_text': m['message_text'],
                'audio_url': m.get('audio_url'),
                'audio_duration': m.get('audio_duration', 0),
                'is_emergency': bool(m.get('is_emergency')),
                'timestamp': m['created_at'],
            }
            for m in local_msgs
        ]

        # 2. 아테나 v4 VTC 채팅 기록 병합
        try:
            upstream = await athena_get(f'/api/v1/vtc/history/{room_id}')
            if isinstance(upstream, dict) and 'history' in upstream:
                res_list.extend(upstream['history'])
        except Exception:
            if direct and direct.is_available:
                try:
                    direct_hist = await asyncio.to_thread(direct.get_channel_history, room_id)
                    if isinstance(direct_hist, dict) and 'history' in direct_hist:
                        res_list.extend(direct_hist['history'])
                except Exception:
                    pass

        return {'history': res_list}

    # ── 지도 타일 (ATHENA tile_server 중계 + 디스크 캐시 + MBTiles 직접 폴백) ──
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
            return Response(path.read_bytes(), media_type=media, headers=headers)
        try:
            upstream_res = await request.app.state.http.get(
                f'{settings.athena_url}/tile_server', params={'src': athena_src, 'z': z, 'x': x, 'y': y})
            if upstream_res.status_code == 204:
                _write(empty, b'')
                return Response(status_code=204, headers=headers)
            if upstream_res.status_code == 200:
                _write(path, upstream_res.content)
                return Response(upstream_res.content, media_type=media, headers=headers)
        except httpx.HTTPError:
            pass

        # 본체 연결 실패 시 direct MBTiles 타일 조회 폴백
        if direct and direct.is_available:
            data, tile_media = await asyncio.to_thread(direct.get_tile, source, z, x, y)
            if data:
                _write(path, data)
                return Response(data, media_type=tile_media or media, headers=headers)
            else:
                _write(empty, b'')
                return Response(status_code=204, headers=headers)

        raise HTTPException(503, 'ATHENA 지도 서버에 연결할 수 없습니다')

    # ── 실시간 표적 (WebSocket) ──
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
                   'resync': True, 'wake': asyncio.Event()}
        ao = store.effective_ao(user['unit_id'])
        await ws.send_json({'op': 'hello', **session_info(user), 'profile': session['profile'],
                            'profiles': profiles})
        reader = asyncio.create_task(_read_loop(ws, session, profiles, user, app, settings))
        sent: dict = {}
        seq = 0
        status_version = -1
        checked_at = time.monotonic()
        try:
            while not reader.done():
                if session['resync']:
                    session['resync'] = False
                    sent = book.view(ao)
                    seq += 1
                    await ws.send_json({'op': 'snapshot', 'seq': seq, 'targets': list(sent.values())})
                else:
                    current = book.view(ao)
                    updates, removed = diff(sent, current)
                    if updates or removed:
                        seq += 1
                        await ws.send_json({'op': 'delta', 'seq': seq, 'upd': updates, 'rm': removed})
                        sent = apply(sent, updates, removed)
                if upstream.status_version != status_version:
                    status_version = upstream.status_version
                    await ws.send_json({'op': 'status', 'athena': upstream.status(), 'profile': session['profile']})
                if time.monotonic() - checked_at > USER_RECHECK_S:
                    checked_at = time.monotonic()
                    if not authenticate(first.get('token')):
                        await _close(ws, 4401)  # 토큰 만료·폐기·계정 정지
                        return
                session['wake'].clear()
                try:
                    await asyncio.wait_for(session['wake'].wait(), timeout=profiles[session['profile']])
                except asyncio.TimeoutError:
                    pass
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            reader.cancel()

    if Path(settings.app_dist).is_dir():
        app.mount('/', StaticFiles(directory=settings.app_dist, html=True), name='app')

    return app


async def _read_loop(ws: WebSocket, session: dict, profiles: dict, user: dict, app: FastAPI, settings: Settings) -> None:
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
            elif op == 'gps':
                await handle_gps_update(user, msg, app, settings)
                session['wake'].set()
    except (WebSocketDisconnect, ValueError, KeyError, RuntimeError):
        pass
    finally:
        session['wake'].set()


async def _close(ws: WebSocket, code: int) -> None:
    try:
        await ws.close(code=code)
    except RuntimeError:
        pass


def _write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.tmp')
    tmp.write_bytes(data)
    tmp.replace(path)
