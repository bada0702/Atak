"""관리자 대시보드 전용 API (/api/admin/*). 관리자(admin) 계정만 쓴다.

부대·인원·토큰 폐기는 기존 /api/units, /api/team/members 를 그대로 쓰고(관리자는 전 제대를 지휘),
여기에는 관리자만 필요한 것만 둔다: 전체 ATHENA 표적, 작전명령 하달, SOS 구조 제대 지정, 부대 장비.
"""
import json
import logging
from pathlib import Path
from typing import Callable

from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel, Field

from .auth import TokenSigner
from .store import Forbidden, Store, StoreError
from .targets import TargetBook


# 토큰 유효기간: 관리자가 바꾼 값은 데이터 폴더에 저장해 재시작해도 유지한다 (없으면 환경변수 기본값)
TTL_FILE = 'token.json'
# 기본 12시간(config.token_ttl_s), 관리자 설정 허용 최대 72시간 (장기 토큰 탈취 피해를 줄인다)
TTL_MIN_H, TTL_MAX_H = 1, 72
log = logging.getLogger(__name__)


def load_token_ttl(data_dir: Path, default_s: int) -> int:
    """저장된 유효기간. 허용 범위(1~72시간)를 벗어난 옛 설정(예: 720시간)은 무시하고 기본값을 쓴다."""
    try:
        hours = float(json.loads((Path(data_dir) / TTL_FILE).read_text(encoding='utf-8'))['ttl_hours'])
        if TTL_MIN_H <= hours <= TTL_MAX_H:
            return int(hours * 3600)
        log.warning('저장된 토큰 유효기간 %.0f시간이 허용 범위(%d~%d시간)를 벗어나 기본값을 씁니다', hours, TTL_MIN_H, TTL_MAX_H)
    except FileNotFoundError:
        pass
    except (ValueError, KeyError, TypeError, OSError) as e:
        log.warning('토큰 유효기간 설정을 읽지 못해 기본값을 씁니다: %s', e)
    return default_s


class TokenTtlBody(BaseModel):
    ttl_hours: int = Field(ge=TTL_MIN_H, le=TTL_MAX_H)


class OrderBody(BaseModel):
    title: str = ''
    assignee_unit: str = ''
    mtype: str | None = None
    priority: str = 'priority'
    purpose: str = ''
    desired: str = ''
    note: str = ''
    target_id: str | None = None
    geom: dict | None = None


class RescueBody(BaseModel):
    unit_id: str = ''
    note: str = ''


class AlertBody(BaseModel):
    text: str = ''
    level: str = 'urgent'
    unit_id: str | None = None


class EquipmentBody(BaseModel):
    unit_id: str | None = None
    name: str | None = None
    category: str | None = None
    serial: str | None = None
    qty: int | None = Field(default=None, ge=0, le=99999)
    status: str | None = None
    note: str | None = None


def register(app: FastAPI, store: Store, book: TargetBook, notify: Callable[[], None],
             current_user: Callable[..., dict], signer: TokenSigner, data_dir: Path) -> None:
    def admin_user(user: dict = Depends(current_user)) -> dict:
        if user['role'] != 'admin':
            raise HTTPException(403, '관리자만 쓸 수 있습니다')
        return user

    def guard(fn, *args):
        try:
            return fn(*args)
        except Forbidden as e:
            raise HTTPException(403, str(e)) from e
        except StoreError as e:
            raise HTTPException(400, str(e)) from e

    @app.get('/api/admin/targets')
    async def all_targets(user: dict = Depends(admin_user)):
        """작전구역과 상관없이 ATHENA 가 가진 표적 전부."""
        return list(book.view(None).values())

    @app.post('/api/admin/orders')
    async def issue_order(body: OrderBody, user: dict = Depends(admin_user)):
        data = {k: v for k, v in body.model_dump().items() if v not in (None, '')}
        task = guard(store.issue_order, user, data)
        notify()
        return task

    @app.post('/api/admin/sos/{sos_id}/rescue')
    async def assign_rescue(sos_id: str, body: RescueBody, user: dict = Depends(admin_user)):
        task, sos = guard(store.assign_rescue, user, sos_id, body.unit_id, body.note)
        notify()
        return {'task': task, 'sos': sos}

    @app.post('/api/admin/alerts')
    async def send_alert(body: AlertBody, user: dict = Depends(admin_user)):
        alert = guard(store.send_alert, user, body.text, body.level, body.unit_id or None)
        notify()
        return alert

    @app.get('/api/admin/settings/token')
    async def token_ttl(user: dict = Depends(admin_user)):
        return {'ttl_hours': signer.ttl_s // 3600, 'min_hours': TTL_MIN_H, 'max_hours': TTL_MAX_H}

    @app.put('/api/admin/settings/token')
    async def set_token_ttl(body: TokenTtlBody, user: dict = Depends(admin_user)):
        """새 유효기간은 이후 로그인부터 적용된다 (이미 발급한 토큰의 만료 시각은 토큰 안에 들어 있어 그대로)."""
        path = Path(data_dir) / TTL_FILE
        tmp = path.with_name(TTL_FILE + '.tmp')
        tmp.write_text(json.dumps({'ttl_hours': body.ttl_hours}), encoding='utf-8')
        tmp.replace(path)
        signer.ttl_s = body.ttl_hours * 3600
        return {'ttl_hours': body.ttl_hours, 'min_hours': TTL_MIN_H, 'max_hours': TTL_MAX_H}

    @app.get('/api/admin/equipment')
    async def list_equipment(user: dict = Depends(admin_user)):
        return store.list_equipment()

    @app.post('/api/admin/equipment')
    async def add_equipment(body: EquipmentBody, user: dict = Depends(admin_user)):
        return guard(store.add_equipment, user, body.model_dump(exclude_none=True))

    @app.patch('/api/admin/equipment/{eq_id}')
    async def edit_equipment(eq_id: str, body: EquipmentBody, user: dict = Depends(admin_user)):
        eq = guard(store.update_equipment, user, eq_id, body.model_dump(exclude_unset=True, exclude_none=True))
        if eq is None:
            raise HTTPException(404, '없는 장비입니다')
        return eq

    @app.delete('/api/admin/equipment/{eq_id}')
    async def remove_equipment(eq_id: str, user: dict = Depends(admin_user)):
        if not store.delete_equipment(eq_id):
            raise HTTPException(404, '없는 장비입니다')
        return {'success': True, 'id': eq_id}
