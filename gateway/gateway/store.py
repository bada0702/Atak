"""제대(부대)·사용자·팀 공유 저장소 (SQLite).

제대는 트리다. 작전구역(AO)이 없는 제대는 상위 제대의 작전구역을 물려받는다.

팀 공유 객체(objects)는 ATHENA 표적과 별개다. 단말이 만든 UUID 를 그대로 키로 써서
통신이 끊겨 같은 보고를 여러 번 보내도 한 번만 저장된다. 바뀔 때마다 전역 일련번호(seq)를
새로 받으므로, 단말은 마지막으로 받은 seq 이후만 다시 받으면 된다.
"""
import json
import re
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

ECHELON_KO = {
    'command': '사령부', 'flotilla': '전단', 'squadron': '전대', 'vessel': '함정',
    'flight': '편대', 'division': '사단', 'brigade': '여단', 'regiment': '연대',
    'battalion': '대대', 'company': '중대', 'platoon': '소대', 'section': '반',
    'squad': '분대', 'team': '팀', 'individual': '개인',
}
ROLES = ('member', 'leader', 'admin')
ROLE_KO = {'member': '대원', 'leader': '지휘자', 'admin': '관리자'}

# 공유 객체 종류. 마커·선·구역은 지도 그리기, contact 는 접촉 보고, request 는 지원·후송 요청,
# sos 는 비상 경보, msg 는 교신 문자·음성, task 는 모바일에서 만든 임무(ATHENA 명령과 별개).
OBJECT_KINDS = ('marker', 'line', 'area', 'contact', 'request', 'sos', 'msg', 'task', 'bda', 'ready')
BDA_RESULTS = ('destroyed', 'neutralized', 'damaged', 'unknown', 'escaped')
BDA_FRIENDLY = ('none', 'light', 'heavy')
EQUIP_STATES = ('ok', 'limited', 'down')
SCOPES = ('all', 'unit')
REQUEST_STATES = ('sent', 'ack', 'approved', 'denied', 'done', 'cancelled')
# 임무 (하나의 임무 ID 로 끝까지 이어진다):
# 등록 → 검토 요청 → 검토 완료 → 계획 승인 요청 → 승인 → 접수 → 수행 중 → 종료 → 복귀 → 결과 보고
# (반려 · 취소 · 중단). assigned 는 예전 임무의 '하달' 로, 승인과 같게 다룬다.
TASK_FLOW = {
    'draft': ('review', 'cancelled'),
    'review': ('reviewed', 'rejected', 'cancelled'),
    'reviewed': ('plan', 'cancelled'),
    'plan': ('approved', 'rejected', 'cancelled'),
    'rejected': ('review', 'plan', 'cancelled'),
    'approved': ('accepted', 'active', 'cancelled'),
    'assigned': ('accepted', 'active', 'cancelled'),
    'accepted': ('active', 'cancelled'),
    'active': ('active', 'done', 'aborted'),  # active → active 는 진행 상황 보고
    'done': ('returned', 'reported'),
    'aborted': ('returned', 'reported'),
    'returned': ('reported',),
}
TASK_STATES = ('draft', 'review', 'reviewed', 'plan', 'approved', 'rejected', 'assigned', 'accepted', 'active',
               'done', 'aborted', 'returned', 'reported', 'cancelled')
TASK_APPROVER_STATES = ('reviewed', 'approved', 'rejected')
TASK_WORKER_STATES = ('accepted', 'active', 'done', 'aborted', 'returned', 'reported')
TASK_TYPES = ('recon', 'surveil', 'strike', 'other')
TASK_OUTCOMES = ('success', 'partial', 'fail')
# 임무를 고치면 어느 부분이 바뀌었는지 이력에 남긴다
TASK_SECTIONS = {
    '임무': ('title', 'mtype', 'purpose', 'desired', 'note', 'priority', 'assignee_unit', 'target_id'),
    '팀·지원': ('team', 'equipment', 'uav', 'coord'),
    '계획': ('plan', 'phases', 'plan_owner'),
}
TASK_LOG_MAX = 60
MAX_DATA_BYTES = 16_384
# 단말이 지도에 만든 표적(마커·접촉 보고)에 매기는 트랙 번호. ATHENA 는 A0001 처럼 쓰므로 M 으로 구분한다
TN_KINDS = ('marker', 'contact')
TN_PREFIX = 'M'
MAX_THUMB_CHARS = 10_000
MAX_GEOM_POINTS = 500

_SCHEMA = """
CREATE TABLE IF NOT EXISTS counters (
    name TEXT PRIMARY KEY,
    value INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS units (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    echelon TEXT NOT NULL,
    parent_id TEXT REFERENCES units(id),
    callsign TEXT,
    ao_lat REAL, ao_lon REAL, ao_radius_nm REAL
);
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    callsign TEXT,
    unit_id TEXT NOT NULL REFERENCES units(id),
    role TEXT NOT NULL DEFAULT 'member',
    password_hash TEXT NOT NULL,
    token_version INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS objects (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    unit_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'all',
    author_id TEXT NOT NULL,
    author_name TEXT NOT NULL,
    callsign TEXT,
    data TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1,
    seq INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS objects_seq ON objects(seq);
CREATE TABLE IF NOT EXISTS positions (
    user_id TEXT PRIMARY KEY,
    lat REAL NOT NULL, lon REAL NOT NULL,
    accuracy REAL, heading REAL, speed REAL,
    symbol TEXT, state TEXT,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    author_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
-- 사용자 교신망: 비밀번호로 참가, 교신은 참여자에게만 전달
CREATE TABLE IF NOT EXISTS nets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS net_members (
    net_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    added_by TEXT,
    joined_at TEXT NOT NULL,
    PRIMARY KEY (net_id, user_id)
);
"""


class StoreError(ValueError):
    pass


class Forbidden(PermissionError):
    pass


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


class Store:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._conn() as c:
            c.executescript(_SCHEMA)
            # 소속 변경 요청(승인 대기) — 기존 DB 에는 열을 더한다
            if 'pending_unit_id' not in [r[1] for r in c.execute('PRAGMA table_info(users)')]:
                c.execute('ALTER TABLE users ADD COLUMN pending_unit_id TEXT')
            # 사용자 트랙 번호 — 내 위치가 ATHENA 에 이 번호의 아군 표적으로 보인다
            if 'tn' not in [r[1] for r in c.execute('PRAGMA table_info(users)')]:
                c.execute('ALTER TABLE users ADD COLUMN tn TEXT')
            self._backfill_tn(c)

    def _next_tn(self, c) -> str:
        """다음 트랙 번호. 지운 표적의 번호는 다시 쓰지 않는다 (같은 번호가 다른 표적을 가리키지 않게)."""
        c.execute("INSERT INTO counters (name, value) VALUES ('tn', 1) ON CONFLICT(name) DO UPDATE SET value = value + 1")
        n = c.execute("SELECT value FROM counters WHERE name='tn'").fetchone()[0]
        return f'{TN_PREFIX}{n:04d}'

    def _backfill_tn(self, c) -> None:
        """TN 이 없던 때 만든 마커·접촉 보고에 만든 순서대로 번호를 매긴다 (단말이 다시 받도록 seq 를 올린다)."""
        if c.execute("SELECT 1 FROM counters WHERE name='tn'").fetchone() is None:
            top = c.execute(f"SELECT MAX(CAST(SUBSTR(json_extract(data, '$.tn'), 2) AS INTEGER)) FROM objects"
                            f" WHERE json_extract(data, '$.tn') LIKE '{TN_PREFIX}%'").fetchone()[0]
            c.execute("INSERT INTO counters (name, value) VALUES ('tn', ?)", (top or 0,))
        rows = c.execute(f"SELECT id, data FROM objects WHERE deleted=0 AND kind IN ({','.join('?' * len(TN_KINDS))})"
                         " AND json_extract(data, '$.tn') IS NULL ORDER BY created_at, seq", TN_KINDS).fetchall()
        for row in c.execute('SELECT id FROM users WHERE tn IS NULL ORDER BY rowid').fetchall():
            c.execute('UPDATE users SET tn=? WHERE id=?', (self._next_tn(c), row['id']))
        for row in rows:
            data = {**json.loads(row['data']), 'tn': self._next_tn(c)}
            seq = c.execute('SELECT COALESCE(MAX(seq), 0) + 1 FROM objects').fetchone()[0]
            c.execute('UPDATE objects SET data=?, rev=rev+1, seq=? WHERE id=?',
                      (json.dumps(data, ensure_ascii=False, separators=(',', ':'), sort_keys=True), seq, row['id']))

    @contextmanager
    def _conn(self):
        conn = sqlite3.connect(self.path, timeout=10)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA foreign_keys = ON')
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    # ── 제대 ──
    def add_unit(self, unit_id: str, name: str, echelon: str, parent_id: str | None = None,
                 callsign: str | None = None, ao: tuple[float, float, float] | None = None) -> dict:
        if echelon not in ECHELON_KO:
            raise StoreError(f'알 수 없는 제대: {echelon} (가능: {", ".join(ECHELON_KO)})')
        if ao is not None:
            lat, lon, radius = ao
            if not (-90 <= lat <= 90 and -180 <= lon <= 180 and radius > 0):
                raise StoreError('작전구역은 위도,경도,반경(NM>0) 이어야 합니다')
        lat, lon, radius = ao if ao else (None, None, None)
        try:
            with self._conn() as c:
                c.execute('INSERT INTO units VALUES (?,?,?,?,?,?,?,?)',
                          (unit_id, name, echelon, parent_id, callsign, lat, lon, radius))
        except sqlite3.IntegrityError as e:
            raise StoreError(f'제대를 추가할 수 없습니다: {e}') from e
        return self.get_unit(unit_id)

    def delete_unit(self, unit_id: str, move_to: str | None = None) -> dict:
        """제대를 지운다. 계정과 기록은 지우지 않고 옮긴다.
        - 소속 팀원·공유 기록 → move_to (안 주면 상위 제대). 옮길 곳이 없는데 팀원이 있으면 거부한다.
        - 하위 제대 → 지워지는 제대의 상위로 한 단계 올라간다 (최상위를 지우면 하위 제대가 최상위가 된다).
        옮긴 곳과 수를 돌려준다."""
        with self._conn() as c:
            row = c.execute('SELECT parent_id FROM units WHERE id=?', (unit_id,)).fetchone()
            if not row:
                raise StoreError(f'제대가 없습니다: {unit_id}')
            parent = row['parent_id']
            dest = move_to or parent
            if dest == unit_id or (dest and not c.execute('SELECT 1 FROM units WHERE id=?', (dest,)).fetchone()):
                raise StoreError('팀원을 옮길 제대가 올바르지 않습니다')
            members = c.execute('SELECT COUNT(*) FROM users WHERE unit_id=?', (unit_id,)).fetchone()[0]
            children = c.execute('SELECT COUNT(*) FROM units WHERE parent_id=?', (unit_id,)).fetchone()[0]
            if members and not dest:
                raise StoreError('최상위 제대를 지우려면 소속 팀원을 옮길 제대를 고르세요')
            try:
                if dest:
                    c.execute('UPDATE users SET unit_id=? WHERE unit_id=?', (dest, unit_id))
                    c.execute('UPDATE objects SET unit_id=? WHERE unit_id=?', (dest, unit_id))
                c.execute('UPDATE units SET parent_id=? WHERE parent_id=?', (parent, unit_id))
                c.execute('UPDATE users SET pending_unit_id=NULL WHERE pending_unit_id=?', (unit_id,))
                c.execute('DELETE FROM units WHERE id=?', (unit_id,))
            except sqlite3.IntegrityError as e:
                raise StoreError('이 제대에 묶인 기록이 남아 있어 지울 수 없습니다') from e
        return {'moved_to': dest, 'members': members, 'children': children, 'children_to': parent}

    def update_unit(self, unit_id: str, fields: dict) -> dict:
        """이름·규모·호출부호·상위 제대 고치기. 자기 자신이나 자기 아래 제대를 상위로 둘 수 없다."""
        unit = self.get_unit(unit_id)
        if not unit:
            raise StoreError(f'제대가 없습니다: {unit_id}')
        sets: dict = {}
        if 'name' in fields:
            name = str(fields['name'] or '').strip()
            if not name:
                raise StoreError('제대 이름을 넣으세요')
            sets['name'] = name
        if 'echelon' in fields:
            if fields['echelon'] not in ECHELON_KO:
                raise StoreError(f'알 수 없는 제대: {fields["echelon"]}')
            sets['echelon'] = fields['echelon']
        if 'callsign' in fields:
            sets['callsign'] = (str(fields['callsign']).strip() or None) if fields['callsign'] else None
        if 'parent_id' in fields:
            parent = fields['parent_id'] or None
            if parent:
                if not self.get_unit(parent):
                    raise StoreError('없는 상위 제대입니다')
                if self.is_under(parent, unit_id):
                    raise StoreError('자기 자신이나 하위 제대를 상위 제대로 둘 수 없습니다')
            sets['parent_id'] = parent
        if sets:
            with self._conn() as c:
                c.execute(f'UPDATE units SET {", ".join(f"{k}=?" for k in sets)} WHERE id=?', (*sets.values(), unit_id))
        return self.get_unit(unit_id)

    def get_unit(self, unit_id: str | None) -> dict | None:
        if not unit_id:
            return None
        with self._conn() as c:
            row = c.execute('SELECT * FROM units WHERE id=?', (unit_id,)).fetchone()
        return dict(row) if row else None

    def list_units(self) -> list[dict]:
        with self._conn() as c:
            return [dict(r) for r in c.execute('SELECT * FROM units ORDER BY id')]

    def set_ao(self, unit_id: str, ao: tuple[float, float, float] | None) -> dict:
        """작전구역 변경. None 이면 지워서 상위 제대(없으면 전체)를 따르게 한다."""
        if ao is not None:
            lat, lon, radius = ao
            if not (-90 <= lat <= 90 and -180 <= lon <= 180 and radius > 0):
                raise StoreError('작전구역은 위도,경도,반경(NM>0) 이어야 합니다')
        lat, lon, radius = ao if ao else (None, None, None)
        with self._conn() as c:
            if c.execute('UPDATE units SET ao_lat=?, ao_lon=?, ao_radius_nm=? WHERE id=?',
                         (lat, lon, radius, unit_id)).rowcount == 0:
                raise StoreError(f'제대가 없습니다: {unit_id}')
        return self.get_unit(unit_id)

    def children(self, unit_id: str | None) -> list[dict]:
        with self._conn() as c:
            return [dict(r) for r in c.execute('SELECT * FROM units WHERE parent_id=? ORDER BY id', (unit_id,))]

    def unit_chain(self, unit_id: str) -> list[dict]:
        """자기 제대부터 최상위까지. 순환이 있어도 멈춘다."""
        chain, seen = [], set()
        current = self.get_unit(unit_id)
        while current and current['id'] not in seen:
            seen.add(current['id'])
            chain.append(current)
            current = self.get_unit(current['parent_id']) if current['parent_id'] else None
        return chain

    def chain_ids(self, unit_id: str) -> set[str]:
        return {u['id'] for u in self.unit_chain(unit_id)}

    def is_under(self, unit_id: str, ancestor_id: str) -> bool:
        """unit_id 가 ancestor_id 와 같거나 그 아래 제대인가."""
        return ancestor_id in self.chain_ids(unit_id)

    def same_branch(self, a: str, b: str) -> bool:
        """두 제대가 같은 계통(한쪽이 다른 쪽의 상위·하위)인가. 형제 제대는 아니다."""
        return self.is_under(a, b) or self.is_under(b, a)

    def effective_ao(self, unit_id: str) -> dict | None:
        for unit in self.unit_chain(unit_id):
            if unit['ao_radius_nm']:
                return {'lat': unit['ao_lat'], 'lon': unit['ao_lon'], 'radius_nm': unit['ao_radius_nm'],
                        'from_unit': unit['id']}
        return None

    # ── 사용자 ──
    def add_user(self, username: str, display_name: str, unit_id: str, password_hash: str,
                 callsign: str | None = None, role: str = 'member') -> dict:
        if role not in ROLES:
            raise StoreError(f'역할은 {ROLES} 중 하나여야 합니다')
        if not username or not username.replace('_', '').replace('-', '').replace('.', '').isalnum():
            raise StoreError('아이디는 영문·숫자·_-. 만 쓸 수 있습니다')
        if not self.get_unit(unit_id):
            raise StoreError(f'제대가 없습니다: {unit_id}')
        user_id = uuid.uuid4().hex
        try:
            with self._conn() as c:
                c.execute('INSERT INTO users (id, username, display_name, callsign, unit_id, role, password_hash, tn)'
                          ' VALUES (?,?,?,?,?,?,?,?)',
                          (user_id, username, display_name, callsign, unit_id, role, password_hash, self._next_tn(c)))
        except sqlite3.IntegrityError as e:
            raise StoreError('이미 있는 아이디입니다') from e
        return self.get_user(user_id)

    def get_user(self, user_id: str) -> dict | None:
        with self._conn() as c:
            row = c.execute('SELECT * FROM users WHERE id=?', (user_id,)).fetchone()
        return dict(row) if row else None

    def get_user_by_username(self, username: str) -> dict | None:
        with self._conn() as c:
            row = c.execute('SELECT * FROM users WHERE username=?', (username,)).fetchone()
        return dict(row) if row else None

    def list_users(self) -> list[dict]:
        with self._conn() as c:
            return [dict(r) for r in c.execute('SELECT * FROM users ORDER BY username')]

    def _update_user(self, username: str, sql: str, args: tuple) -> dict:
        with self._conn() as c:
            cur = c.execute(sql, (*args, username))
            if cur.rowcount == 0:
                raise StoreError(f'사용자가 없습니다: {username}')
        return self.get_user_by_username(username)

    def revoke_tokens(self, username: str) -> dict:
        """발급된 토큰을 모두 무효로 만든다 (단말 분실 시)."""
        return self._update_user(username, 'UPDATE users SET token_version = token_version + 1 WHERE username=?', ())

    def set_active(self, username: str, active: bool) -> dict:
        return self._update_user(username, 'UPDATE users SET active=?, token_version = token_version + 1'
                                           ' WHERE username=?', (1 if active else 0,))

    def set_password(self, username: str, password_hash: str) -> dict:
        return self._update_user(username, 'UPDATE users SET password_hash=?, token_version = token_version + 1'
                                           ' WHERE username=?', (password_hash,))

    def set_role(self, username: str, role: str) -> dict:
        if role not in ROLES:
            raise StoreError(f'역할은 {ROLES} 중 하나여야 합니다')
        return self._update_user(username, 'UPDATE users SET role=? WHERE username=?', (role,))

    def update_user(self, user_id: str, fields: dict) -> dict:
        """이름·호출부호·소속·역할 고치기 (비밀번호는 set_password)."""
        sets: dict = {}
        if 'display_name' in fields:
            name = str(fields['display_name'] or '').strip()
            if not name:
                raise StoreError('이름을 넣으세요')
            sets['display_name'] = name
        if 'callsign' in fields:
            sets['callsign'] = (str(fields['callsign']).strip() or None) if fields['callsign'] else None
        if 'unit_id' in fields:
            if not self.get_unit(fields['unit_id']):
                raise StoreError(f'제대가 없습니다: {fields["unit_id"]}')
            sets['unit_id'] = fields['unit_id']
            sets['pending_unit_id'] = None  # 소속이 정해지면 걸어 둔 요청은 끝난다
        if 'pending_unit_id' in fields:
            if fields['pending_unit_id'] and not self.get_unit(fields['pending_unit_id']):
                raise StoreError(f'제대가 없습니다: {fields["pending_unit_id"]}')
            sets['pending_unit_id'] = fields['pending_unit_id'] or None
        if 'role' in fields:
            if fields['role'] not in ROLES:
                raise StoreError(f'역할은 {ROLES} 중 하나여야 합니다')
            sets['role'] = fields['role']
        with self._conn() as c:
            if sets:
                c.execute(f'UPDATE users SET {", ".join(f"{k}=?" for k in sets)} WHERE id=?', (*sets.values(), user_id))
            row = c.execute('SELECT * FROM users WHERE id=?', (user_id,)).fetchone()
        if not row:
            raise StoreError('팀원을 찾을 수 없습니다')
        return dict(row)

    def set_username(self, user_id: str, username: str) -> dict:
        username = (username or '').strip()
        if not username or not username.replace('_', '').replace('-', '').replace('.', '').isalnum():
            raise StoreError('아이디는 영문·숫자·_-. 만 쓸 수 있습니다')
        try:
            with self._conn() as c:
                c.execute('UPDATE users SET username=? WHERE id=?', (username, user_id))
        except sqlite3.IntegrityError as e:
            raise StoreError('이미 쓰이는 아이디입니다') from e
        return self.get_user(user_id)

    def count_admins(self) -> int:
        with self._conn() as c:
            return c.execute("SELECT COUNT(*) FROM users WHERE role='admin' AND active=1").fetchone()[0]

    def delete_user(self, user_id: str) -> bool:
        with self._conn() as c:
            c.execute('DELETE FROM positions WHERE user_id=?', (user_id,))
            return c.execute('DELETE FROM users WHERE id=?', (user_id,)).rowcount > 0

    # ── 권한 ──
    def can_command(self, actor: dict, unit_id: str) -> bool:
        """actor 가 unit_id 제대를 지휘(관리)할 수 있는가. 관리자는 전부, 지휘자는 자기 제대와 그 아래."""
        if actor['role'] == 'admin':
            return True
        return actor['role'] == 'leader' and self.is_under(unit_id, actor['unit_id'])

    # ── 팀 공유 객체 ──
    def visible(self, viewer: dict, obj: dict) -> bool:
        # 사용자 교신망의 교신은 참여자만 (관리자도 참여해야 읽는다)
        if obj['kind'] == 'msg':
            net_id = net_of(obj['data'].get('channel'))
            if net_id:
                return self.is_net_member(net_id, viewer['id'])
        if obj['scope'] == 'all' or viewer['role'] == 'admin':
            return True
        return self.same_branch(viewer['unit_id'], obj['unit_id'])

    def can_edit(self, actor: dict, obj: dict) -> bool:
        return obj['author_id'] == actor['id'] or self.can_command(actor, obj['unit_id'])

    def get_object(self, obj_id: str) -> dict | None:
        with self._conn() as c:
            row = c.execute('SELECT * FROM objects WHERE id=?', (obj_id,)).fetchone()
        return _obj(row) if row else None

    def live_objects(self, kind: str, scope: str | None = None) -> list[dict]:
        """지워지지 않은 객체 (멀티캐스트 재전송용)."""
        sql, args = 'SELECT * FROM objects WHERE kind=? AND deleted=0', [kind]
        if scope:
            sql, args = sql + ' AND scope=?', args + [scope]
        with self._conn() as c:
            return [_obj(r) for r in c.execute(sql, args).fetchall()]

    def visible_live_objects(self, viewer: dict, kinds: tuple[str, ...]) -> list[dict]:
        """viewer 가 볼 수 있는, 지워지지 않은 객체 (AI 참모 상황 요약용)."""
        marks = ','.join('?' * len(kinds))
        with self._conn() as c:
            rows = c.execute(f'SELECT * FROM objects WHERE deleted=0 AND kind IN ({marks})', kinds).fetchall()
        return [o for o in map(_obj, rows) if self.visible(viewer, o)]

    def removed_mobile_targets(self, hours: float = 24) -> list[str]:
        """ATHENA 에서 내려야 할 모바일 표적 id: 최근 지운 것 + '내 계통만' 으로 바꾼 것 (멀티캐스트 삭제 재전송용)."""
        since = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat(timespec='seconds')
        marks = ','.join('?' * len(TN_KINDS))
        with self._conn() as c:
            rows = c.execute(f"SELECT id FROM objects WHERE kind IN ({marks}) AND"
                             " ((deleted=1 AND updated_at >= ?) OR (deleted=0 AND scope='unit'))", (*TN_KINDS, since))
            return [r['id'] for r in rows]

    def max_seq(self) -> int:
        with self._conn() as c:
            return c.execute('SELECT COALESCE(MAX(seq), 0) FROM objects').fetchone()[0]

    def objects_since(self, viewer: dict, since: int, limit: int = 300) -> tuple[list[dict], int, bool]:
        """since 이후 바뀐 객체 (보이는 것만). (목록, 마지막 seq, 더 남았는가).

        삭제된 객체는 id 와 deleted 만 보낸다. 안 보이는 객체도 seq 는 넘어가야 하므로 마지막 seq 는
        읽은 행 기준이다.
        """
        with self._conn() as c:
            rows = c.execute('SELECT * FROM objects WHERE seq > ? ORDER BY seq LIMIT ?', (since, limit + 1)).fetchall()
        more = len(rows) > limit
        rows = rows[:limit]
        last = rows[-1]['seq'] if rows else since
        out = []
        for r in rows:
            o = _obj(r)
            if o['deleted']:
                out.append({'id': o['id'], 'kind': o['kind'], 'deleted': True, 'seq': o['seq']})
            elif self.visible(viewer, o):
                out.append(o)
        return out, last, more

    def put_object(self, actor: dict, obj_id: str, kind: str, data: dict, scope: str = 'all') -> tuple[dict, bool]:
        """객체 생성 또는 수정. (객체, 바뀌었는가). 같은 내용을 다시 보내면 아무것도 바꾸지 않는다."""
        _check_id(obj_id)
        if kind not in OBJECT_KINDS:
            raise StoreError(f'알 수 없는 객체 종류: {kind}')
        if scope not in SCOPES:
            raise StoreError(f'공유 범위는 {SCOPES} 중 하나입니다')
        data = validate_data(kind, data)
        if kind == 'msg':
            net_id = net_of(data.get('channel'))
            if net_id and not self.is_net_member(net_id, actor['id']):
                raise Forbidden('참가한 교신망에만 송신할 수 있습니다')
        text = json.dumps(data, ensure_ascii=False, separators=(',', ':'), sort_keys=True)
        ts = now_iso()
        with self._conn() as c:
            c.execute('BEGIN IMMEDIATE')
            row = c.execute('SELECT * FROM objects WHERE id=?', (obj_id,)).fetchone()
            seq = c.execute('SELECT COALESCE(MAX(seq), 0) + 1 FROM objects').fetchone()[0]
            if row is None:
                if kind in TN_KINDS:
                    data['tn'] = self._next_tn(c)
                    text = json.dumps(data, ensure_ascii=False, separators=(',', ':'), sort_keys=True)
                c.execute('INSERT INTO objects (id, kind, unit_id, scope, author_id, author_name, callsign, data,'
                          ' rev, seq, deleted, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,1,?,0,?,?)',
                          (obj_id, kind, actor['unit_id'], scope, actor['id'], actor['display_name'],
                           actor.get('callsign'), text, seq, ts, ts))
                changed = True
            else:
                cur = _obj(row)
                if cur['kind'] != kind:
                    raise StoreError('객체 종류는 바꿀 수 없습니다')
                if cur['deleted']:
                    raise StoreError('삭제된 객체입니다')
                if not self.can_edit(actor, cur):
                    raise Forbidden('작성자나 지휘자만 고칠 수 있습니다')
                if kind == 'msg':
                    raise StoreError('보낸 교신은 고칠 수 없습니다')
                # 요청 상태·수신 확인·TN 은 전용 경로(서버)로만 바꾼다 (작성자가 덮어쓰지 못하게)
                for keep in ('status', 'log', 'acks') + (('debrief',) if kind == 'task' else ()) + (('tn',) if kind in TN_KINDS else ()):
                    if keep in cur['data']:
                        data[keep] = cur['data'][keep]
                if row['data'] == json.dumps(data, ensure_ascii=False, separators=(',', ':'), sort_keys=True) \
                        and cur['scope'] == scope:
                    return cur, False
                if kind == 'task' and cur['data'].get('status') != 'draft':
                    changed_parts = [name for name, keys in TASK_SECTIONS.items()
                                     if any(cur['data'].get(k) != data.get(k) for k in keys)]
                    if changed_parts:
                        log = list(data.get('log') or [])
                        log.append({'status': 'edit', 'by': actor.get('callsign') or actor['display_name'],
                                    'note': ' · '.join(changed_parts) + ' 변경', 'at': ts})
                        data['log'] = log[-TASK_LOG_MAX:]
                text = json.dumps(data, ensure_ascii=False, separators=(',', ':'), sort_keys=True)
                c.execute('UPDATE objects SET data=?, scope=?, rev=rev+1, seq=?, updated_at=? WHERE id=?',
                          (text, scope, seq, ts, obj_id))
                changed = True
        return self.get_object(obj_id), changed

    def delete_object(self, actor: dict, obj_id: str) -> dict | None:
        with self._conn() as c:
            c.execute('BEGIN IMMEDIATE')
            row = c.execute('SELECT * FROM objects WHERE id=?', (obj_id,)).fetchone()
            if row is None:
                return None
            cur = _obj(row)
            if cur['deleted']:
                return cur
            if not self.can_edit(actor, cur):
                raise Forbidden('작성자나 지휘자만 지울 수 있습니다')
            seq = c.execute('SELECT COALESCE(MAX(seq), 0) + 1 FROM objects').fetchone()[0]
            c.execute("UPDATE objects SET deleted=1, data='{}', rev=rev+1, seq=?, updated_at=? WHERE id=?",
                      (seq, now_iso(), obj_id))
        return self.get_object(obj_id)

    def _mutate(self, obj_id: str, fn) -> dict:
        """data 를 읽고 고쳐 쓰는 작업을 한 트랜잭션으로 한다 (동시에 두 명이 수신 확인해도 빠지지 않게)."""
        with self._conn() as c:
            c.execute('BEGIN IMMEDIATE')
            row = c.execute('SELECT * FROM objects WHERE id=?', (obj_id,)).fetchone()
            if row is None or row['deleted']:
                raise StoreError('없는 객체입니다')
            cur = _obj(row)
            data = fn(cur)
            if data is None:
                return cur
            seq = c.execute('SELECT COALESCE(MAX(seq), 0) + 1 FROM objects').fetchone()[0]
            c.execute('UPDATE objects SET data=?, rev=rev+1, seq=?, updated_at=? WHERE id=?',
                      (json.dumps(data, ensure_ascii=False, separators=(',', ':'), sort_keys=True), seq, now_iso(), obj_id))
        return self.get_object(obj_id)

    def ack_object(self, actor: dict, obj_id: str) -> dict:
        def fn(cur):
            if cur['kind'] not in ('sos', 'request', 'contact', 'msg'):
                raise StoreError('수신 확인할 수 없는 객체입니다')
            if not self.visible(actor, cur):
                raise Forbidden('볼 수 없는 객체입니다')
            acks = list(cur['data'].get('acks') or [])
            if any(a.get('user_id') == actor['id'] for a in acks):
                return None
            acks.append({'user_id': actor['id'], 'callsign': actor.get('callsign') or actor['display_name'],
                         'at': now_iso()})
            return {**cur['data'], 'acks': acks[-50:]}
        return self._mutate(obj_id, fn)

    def set_request_status(self, actor: dict, obj_id: str, status: str, note: str = '',
                           debrief: dict | None = None) -> dict:
        if status not in REQUEST_STATES + TASK_STATES:
            raise StoreError(f'상태는 {REQUEST_STATES + TASK_STATES} 중 하나입니다')

        def fn(cur):
            if cur['kind'] == 'task':
                return self._task_status(actor, cur, status, note, debrief)
            if cur['kind'] not in ('request', 'sos'):
                raise StoreError('상태를 바꿀 수 없는 객체입니다')
            if status not in REQUEST_STATES:
                raise StoreError(f'요청 상태는 {REQUEST_STATES} 중 하나입니다')
            mine = cur['author_id'] == actor['id']
            # 작성자는 취소·완료만, 처리(접수·승인·거부)는 상위 지휘자만 (자기 요청을 스스로 승인하지 못하게)
            if status in ('cancelled', 'done') and mine:
                pass
            elif not (self.can_command(actor, cur['unit_id']) and (not mine or actor['role'] == 'admin')):
                raise Forbidden('요청을 처리할 권한이 없습니다')
            log = list(cur['data'].get('log') or [])
            log.append({'status': status, 'by': actor.get('callsign') or actor['display_name'],
                        'note': str(note)[:200], 'at': now_iso()})
            return {**cur['data'], 'status': status, 'log': log[-30:]}
        return self._mutate(obj_id, fn)

    def _task_status(self, actor: dict, cur: dict, status: str, note: str, debrief: dict | None = None) -> dict:
        """임무 단계. 검토·승인·반려는 상위 지휘자만(자기 임무는 스스로 승인 못 한다),
        접수부터 결과 보고까지는 임무를 받은 제대도, 나머지는 만든 사람·지휘자."""
        if status not in TASK_STATES:
            raise StoreError(f'임무 상태는 {TASK_STATES} 중 하나입니다')
        if not self.visible(actor, cur):
            raise Forbidden('볼 수 없는 임무입니다')
        if status not in TASK_FLOW.get(cur['data'].get('status'), ()):
            raise StoreError('지금 단계에서는 할 수 없는 처리입니다')
        mine = cur['author_id'] == actor['id']
        assignee = cur['data'].get('assignee_unit')
        worker = bool(assignee) and assignee == actor['unit_id']
        if status in TASK_APPROVER_STATES:
            allowed = self.can_command(actor, cur['unit_id']) and (not mine or actor['role'] == 'admin')
        else:
            allowed = self.can_edit(actor, cur) or (worker and status in TASK_WORKER_STATES)
        if not allowed:
            raise Forbidden('임무 상태를 바꿀 권한이 없습니다')
        by = actor.get('callsign') or actor['display_name']
        data = {**cur['data'], 'status': status}
        if status == 'reported':
            data['debrief'] = {**_debrief(debrief), 'by': by, 'at': now_iso()}
        log = list(cur['data'].get('log') or [])
        log.append({'status': status, 'by': by, 'note': str(note)[:200], 'at': now_iso()})
        data['log'] = log[-TASK_LOG_MAX:]
        return data

    # ── 사용자 교신망 ──
    def get_net(self, net_id: str) -> dict | None:
        with self._conn() as c:
            row = c.execute('SELECT * FROM nets WHERE id=?', (net_id,)).fetchone()
        return dict(row) if row else None

    def is_net_member(self, net_id: str, user_id: str) -> bool:
        with self._conn() as c:
            return c.execute('SELECT 1 FROM net_members WHERE net_id=? AND user_id=?', (net_id, user_id)).fetchone() is not None

    def can_manage_net(self, actor: dict, net: dict) -> bool:
        return net['owner_id'] == actor['id'] or actor['role'] == 'admin'

    def list_nets(self, viewer: dict) -> list[dict]:
        """모든 망 (이름·참여 수·내 참가 여부). 비밀번호 해시는 내보내지 않는다."""
        with self._conn() as c:
            rows = c.execute(
                'SELECT n.id, n.name, n.owner_id, n.created_at, u.display_name AS owner_name, u.callsign AS owner_callsign,'
                ' (SELECT COUNT(*) FROM net_members m WHERE m.net_id=n.id) AS member_count,'
                ' EXISTS(SELECT 1 FROM net_members m WHERE m.net_id=n.id AND m.user_id=?) AS joined'
                ' FROM nets n LEFT JOIN users u ON u.id=n.owner_id ORDER BY n.created_at', (viewer['id'],)).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d['joined'] = bool(d['joined'])
            d['manage'] = d['owner_id'] == viewer['id'] or viewer['role'] == 'admin'
            out.append(d)
        return out

    def net_history(self, net_id: str, limit: int = 200) -> list[dict]:
        """망의 최근 교신 (새로 참가한 사람이 앞선 교신을 볼 수 있게)"""
        channel = f'net:{net_id}'
        with self._conn() as c:
            rows = c.execute("SELECT * FROM objects WHERE kind='msg' AND deleted=0 ORDER BY seq DESC LIMIT 2000").fetchall()
        out = [o for o in (_obj(r) for r in rows) if o['data'].get('channel') == channel][:limit]
        return list(reversed(out))

    def net_members(self, net_id: str) -> list[dict]:
        with self._conn() as c:
            rows = c.execute('SELECT u.*, m.joined_at FROM net_members m JOIN users u ON u.id=m.user_id'
                             ' WHERE m.net_id=? ORDER BY m.joined_at', (net_id,)).fetchall()
        return [{**public_user(dict(r)), 'joined_at': r['joined_at']} for r in rows]

    def create_net(self, actor: dict, name: str, password_hash: str) -> dict:
        name = name.strip()
        if not name or len(name) > 40:
            raise StoreError('망 이름은 1~40자입니다')
        net_id = uuid.uuid4().hex[:12]
        ts = now_iso()
        with self._conn() as c:
            if c.execute('SELECT 1 FROM nets WHERE name=?', (name,)).fetchone():
                raise StoreError('같은 이름의 교신망이 있습니다')
            c.execute('INSERT INTO nets (id, name, password_hash, owner_id, created_at) VALUES (?,?,?,?,?)',
                      (net_id, name, password_hash, actor['id'], ts))
            c.execute('INSERT INTO net_members (net_id, user_id, added_by, joined_at) VALUES (?,?,?,?)',
                      (net_id, actor['id'], actor['id'], ts))
        return self.get_net(net_id)

    def add_net_member(self, actor: dict, net_id: str, user_id: str) -> None:
        """참가(비밀번호는 호출 쪽에서 확인) 또는 망 관리자가 사용자 추가"""
        if not self.get_user(user_id):
            raise StoreError('없는 사용자입니다')
        with self._conn() as c:
            c.execute('INSERT OR IGNORE INTO net_members (net_id, user_id, added_by, joined_at) VALUES (?,?,?,?)',
                      (net_id, user_id, actor['id'], now_iso()))

    def remove_net_member(self, actor: dict, net_id: str, user_id: str) -> None:
        net = self.get_net(net_id)
        if not net:
            raise StoreError('없는 교신망입니다')
        if user_id != actor['id'] and not self.can_manage_net(actor, net):
            raise Forbidden('망 관리자만 내보낼 수 있습니다')
        if user_id == net['owner_id']:
            raise StoreError('망 관리자는 내보낼 수 없습니다 (망을 삭제하세요)')
        with self._conn() as c:
            c.execute('DELETE FROM net_members WHERE net_id=? AND user_id=?', (net_id, user_id))

    def delete_net(self, actor: dict, net_id: str) -> int:
        """망과 그 망의 교신을 지운다. 지운 교신 수."""
        net = self.get_net(net_id)
        if not net:
            raise StoreError('없는 교신망입니다')
        if not self.can_manage_net(actor, net):
            raise Forbidden('망 관리자만 삭제할 수 있습니다')
        channel = f'net:{net_id}'
        with self._conn() as c:
            c.execute('BEGIN IMMEDIATE')
            rows = c.execute("SELECT id, data FROM objects WHERE kind='msg' AND deleted=0").fetchall()
            ids = [r['id'] for r in rows if json.loads(r['data'] or '{}').get('channel') == channel]
            seq = c.execute('SELECT COALESCE(MAX(seq), 0) FROM objects').fetchone()[0]
            ts = now_iso()
            for oid in ids:
                seq += 1
                c.execute("UPDATE objects SET deleted=1, data='{}', rev=rev+1, seq=?, updated_at=? WHERE id=?", (seq, ts, oid))
            c.execute('DELETE FROM net_members WHERE net_id=?', (net_id,))
            c.execute('DELETE FROM nets WHERE id=?', (net_id,))
        return len(ids)

    # ── 위치 (PLI) ──
    def put_position(self, user_id: str, pos: dict, ts: float) -> None:
        with self._conn() as c:
            c.execute('INSERT INTO positions (user_id, lat, lon, accuracy, heading, speed, symbol, state, updated_at)'
                      ' VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET lat=excluded.lat,'
                      ' lon=excluded.lon, accuracy=excluded.accuracy, heading=excluded.heading, speed=excluded.speed,'
                      ' symbol=excluded.symbol, state=excluded.state, updated_at=excluded.updated_at',
                      (user_id, pos['lat'], pos['lon'], pos.get('accuracy'), pos.get('heading'), pos.get('speed'),
                       pos.get('symbol'), pos.get('state'), ts))

    def list_positions(self) -> list[dict]:
        with self._conn() as c:
            return [dict(r) for r in c.execute('SELECT * FROM positions')]

    # ── 첨부 파일 ──
    def add_file(self, author_id: str, filename: str, mime: str, size: int) -> dict:
        fid = uuid.uuid4().hex
        with self._conn() as c:
            c.execute('INSERT INTO files VALUES (?,?,?,?,?,?)', (fid, author_id, filename, mime, size, now_iso()))
        return self.get_file(fid)

    def get_file(self, fid: str) -> dict | None:
        with self._conn() as c:
            row = c.execute('SELECT * FROM files WHERE id=?', (fid,)).fetchone()
        return dict(row) if row else None


def net_of(channel) -> str | None:
    """'net:<id>' 채널이면 망 id"""
    ch = str(channel or '')
    return ch[4:] if ch.startswith('net:') and len(ch) > 4 else None


def _check_id(obj_id: str) -> None:
    if not obj_id or len(obj_id) > 64 or not obj_id.replace('-', '').replace('_', '').isalnum():
        raise StoreError('객체 ID 는 영문·숫자·-_ 64자 이내입니다')


def _obj(row) -> dict:
    o = dict(row)
    o['data'] = json.loads(o['data'] or '{}')
    o['deleted'] = bool(o['deleted'])
    return o


def _coord(p) -> list[float]:
    if not (isinstance(p, (list, tuple)) and len(p) == 2):
        raise StoreError('좌표는 [경도, 위도] 입니다')
    lon, lat = float(p[0]), float(p[1])
    if not (-180 <= lon <= 180 and -90 <= lat <= 90):
        raise StoreError('좌표 범위를 벗어났습니다')
    return [round(lon, 6), round(lat, 6)]


def validate_geom(g) -> dict:
    if not isinstance(g, dict):
        raise StoreError('위치(geom)가 필요합니다')
    t, coords = g.get('type'), g.get('coordinates')
    try:
        if t == 'Point':
            return {'type': t, 'coordinates': _coord(coords)}
        if t == 'LineString':
            pts = [_coord(p) for p in coords]
            if not 2 <= len(pts) <= MAX_GEOM_POINTS:
                raise StoreError('선은 점 2개 이상이어야 합니다')
            return {'type': t, 'coordinates': pts}
        if t == 'Polygon':
            ring = [_coord(p) for p in coords[0]]
            if not 4 <= len(ring) <= MAX_GEOM_POINTS:
                raise StoreError('구역은 점 3개 이상이어야 합니다')
            if ring[0] != ring[-1]:
                ring.append(ring[0])
            return {'type': t, 'coordinates': [ring]}
    except (TypeError, ValueError, IndexError) as e:
        raise StoreError('위치 형식이 잘못되었습니다') from e
    raise StoreError('위치는 Point·LineString·Polygon 중 하나입니다')


GEOM_KIND = {'marker': ('Point',), 'contact': ('Point',), 'sos': ('Point',), 'request': ('Point',),
             'line': ('LineString',), 'area': ('Polygon',)}


def validate_data(kind: str, data) -> dict:
    if not isinstance(data, dict):
        raise StoreError('data 는 객체여야 합니다')
    data = {k: v for k, v in data.items()
            if k not in ('status', 'log', 'acks') and not (kind == 'task' and k == 'debrief')
            and not (kind in TN_KINDS and k == 'tn')}
    if kind in GEOM_KIND:
        geom = validate_geom(data.get('geom'))
        if geom['type'] not in GEOM_KIND[kind]:
            raise StoreError(f'{kind} 의 위치는 {GEOM_KIND[kind][0]} 이어야 합니다')
        data['geom'] = geom
    elif 'geom' in data and data['geom'] is not None:
        data['geom'] = validate_geom(data['geom'])
    if kind == 'msg':
        if not str(data.get('channel') or '').strip():
            raise StoreError('교신 채널이 필요합니다')
        if not (str(data.get('text') or '').strip() or data.get('file')):
            raise StoreError('내용이 비었습니다')
    if kind in ('request', 'sos'):
        data['status'] = 'sent'
    if kind == 'task':
        title = str(data.get('title') or '').strip()
        if not title:
            raise StoreError('임무 제목이 필요합니다')
        data['title'] = title[:80]
        data['status'] = 'draft'
        _task_fields(data)
    if 'thumb' in data:  # 첨부 썸네일: 작은 JPEG data URI 만 받는다 (그 밖의 주소·큰 값은 버린다)
        thumb = data['thumb']
        if not (isinstance(thumb, str) and thumb.startswith('data:image/jpeg;base64,') and len(thumb) <= MAX_THUMB_CHARS):
            del data['thumb']
    if kind == 'bda':  # 교전 결과 보고
        if data.get('result') not in BDA_RESULTS:
            raise StoreError('교전 결과가 올바르지 않습니다')
        if data.get('friendly', 'none') not in BDA_FRIENDLY:
            raise StoreError('아군 피해 구분이 올바르지 않습니다')
        if not str(data.get('target_name') or '').strip():
            raise StoreError('표적 이름이 필요합니다')
        data['friendly'] = data.get('friendly', 'none')
        data['casualties'] = _bounded(data.get('casualties', 0), 0, 999, '인원 피해')
    if kind == 'ready':  # 전투력 보고
        if not str(data.get('unit_id') or '').strip():
            raise StoreError('보고할 제대가 필요합니다')
        data['total'] = _bounded(data.get('total'), 1, 9999, '총원')
        data['present'] = _bounded(data.get('present'), 0, data['total'], '가용 인원')
        data['ammo'] = _bounded(data.get('ammo'), 0, 100, '탄약')
        data['fuel'] = _bounded(data.get('fuel'), 0, 100, '연료')
        if data.get('equipment') not in EQUIP_STATES:
            raise StoreError('장비 상태가 올바르지 않습니다')
    if len(json.dumps(data, ensure_ascii=False)) > MAX_DATA_BYTES:
        raise StoreError('내용이 너무 깁니다')
    return data


def _text(value, limit: int) -> str:
    return str(value or '').strip()[:limit]


def _rows(value, limit: int, name: str, keys: dict[str, int]) -> list[dict]:
    """이름이 있는 줄 목록 (팀원·계획 단계). keys 는 받을 필드와 길이 제한."""
    if not isinstance(value, list) or len(value) > limit:
        raise StoreError(f'{name} 은(는) {limit}개까지 넣을 수 있습니다')
    out = []
    for item in value:
        if not isinstance(item, dict) or not _text(item.get('name'), keys['name']):
            raise StoreError(f'{name} 의 이름이 비었습니다')
        row = {k: _text(item.get(k), n) for k, n in keys.items()}
        out.append({k: v for k, v in row.items() if v})
    return out


def _task_fields(data: dict) -> None:
    """임무 종류·목적, 팀 편성, 작전계획을 검사하고 빈 값은 뺀다."""
    if data.get('mtype') and data['mtype'] not in TASK_TYPES:
        raise StoreError(f'임무 종류는 {TASK_TYPES} 중 하나입니다')
    for key in ('purpose', 'desired', 'equipment', 'coord'):
        data[key] = _text(data.get(key), 400)
    data['plan_owner'] = _text(data.get('plan_owner'), 40)
    if 'uav' in data:
        data['uav'] = bool(data['uav'])
    if data.get('team'):
        data['team'] = _rows(data['team'], 20, '팀원', {'name': 40, 'role': 40})
    if data.get('phases'):
        data['phases'] = _rows(data['phases'], 12, '계획 단계', {'name': 60, 'at': 16, 'owner': 40})
    if data.get('plan'):
        if not isinstance(data['plan'], dict):
            raise StoreError('작전계획 시각이 올바르지 않습니다')
        plan = {k: _text(data['plan'].get(k), 16) for k in ('depart', 'start', 'end', 'rtb')}
        if any(v and not re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d', v) for v in plan.values()):
            raise StoreError('작전계획 시각은 YYYY-MM-DDTHH:MM 형식입니다')
        data['plan'] = {k: v for k, v in plan.items() if v}
    for key in ('mtype', 'purpose', 'desired', 'equipment', 'coord', 'plan_owner', 'team', 'phases', 'plan'):
        if not data.get(key):
            data.pop(key, None)


def _debrief(value) -> dict:
    """임무 결과 보고 본문."""
    if not isinstance(value, dict) or value.get('outcome') not in TASK_OUTCOMES:
        raise StoreError(f'임무 결과는 {TASK_OUTCOMES} 중 하나입니다')
    summary = _text(value.get('summary'), 600)
    if not summary:
        raise StoreError('수행 결과를 적어야 합니다')
    out = {'outcome': value['outcome'], 'summary': summary,
           'notes': _text(value.get('notes'), 600), 'target_update': _text(value.get('target_update'), 400)}
    return {k: v for k, v in out.items() if v}


def _bounded(value, low: int, high: int, name: str) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError) as e:
        raise StoreError(f'{name} 값이 숫자가 아닙니다') from e
    if not low <= n <= high:
        raise StoreError(f'{name} 은(는) {low}~{high} 사이여야 합니다')
    return n


def public_user(user: dict) -> dict:
    return {**{k: user[k] for k in ('id', 'username', 'display_name', 'callsign', 'unit_id', 'role')},
            'pending_unit_id': user.get('pending_unit_id'), 'tn': user.get('tn')}


def public_unit(unit: dict | None) -> dict | None:
    if not unit:
        return None
    return {'id': unit['id'], 'name': unit['name'], 'echelon': unit['echelon'],
            'echelon_ko': ECHELON_KO.get(unit['echelon'], unit['echelon']),
            'callsign': unit['callsign'], 'parent_id': unit['parent_id']}
