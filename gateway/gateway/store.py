"""제대(부대)·사용자 저장소 (SQLite).

제대는 트리다. 작전구역(AO)이 없는 제대는 상위 제대의 작전구역을 물려받는다.
명령은 아래로, 보고·요청은 위로 흐르게 할 기반이다 (3단계 이후).
"""
import sqlite3
import uuid
from contextlib import contextmanager
from pathlib import Path

ECHELON_KO = {
    'command': '사령부', 'flotilla': '전단', 'squadron': '전대', 'vessel': '함정',
    'flight': '편대', 'battalion': '대대', 'company': '중대', 'platoon': '소대',
    'squad': '분대', 'team': '팀', 'individual': '개인',
}
ROLES = ('member', 'leader')

_SCHEMA = """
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
CREATE TABLE IF NOT EXISTS media_reports (
    id TEXT PRIMARY KEY,
    author_id TEXT NOT NULL,
    author_name TEXT NOT NULL,
    callsign TEXT,
    media_type TEXT NOT NULL,
    filename TEXT NOT NULL,
    url TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS radio_messages (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    author_name TEXT NOT NULL,
    callsign TEXT,
    message_text TEXT NOT NULL,
    audio_url TEXT,
    audio_duration REAL,
    is_emergency INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
"""


class StoreError(ValueError):
    pass


class Store:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._conn() as c:
            c.executescript(_SCHEMA)

    @contextmanager
    def _conn(self):
        conn = sqlite3.connect(self.path)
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

    def get_unit(self, unit_id: str) -> dict | None:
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

    def children(self, unit_id: str) -> list[dict]:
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
        if not self.get_unit(unit_id):
            raise StoreError(f'제대가 없습니다: {unit_id}')
        user_id = uuid.uuid4().hex
        try:
            with self._conn() as c:
                c.execute('INSERT INTO users (id, username, display_name, callsign, unit_id, role, password_hash)'
                          ' VALUES (?,?,?,?,?,?,?)',
                          (user_id, username, display_name, callsign, unit_id, role, password_hash))
        except sqlite3.IntegrityError as e:
            raise StoreError(f'사용자를 추가할 수 없습니다: {e}') from e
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

    def delete_user(self, user_id: str) -> bool:
        """팀원(사용자) 영구 삭제."""
        with self._conn() as c:
            cur = c.execute('DELETE FROM users WHERE id=?', (user_id,))
            return cur.rowcount > 0

    # ── 현장 미디어 보고 (사진/동영상) ──
    def add_media_report(self, author_id: str, author_name: str, callsign: str | None,
                         media_type: str, filename: str, url: str, lat: float, lon: float,
                         note: str = '') -> dict:
        from datetime import datetime
        media_id = f"med-{uuid.uuid4().hex[:12]}"
        now_iso = datetime.now().isoformat(timespec='seconds')
        with self._conn() as c:
            c.execute(
                'INSERT INTO media_reports (id, author_id, author_name, callsign, media_type, filename, url, lat, lon, note, created_at)'
                ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                (media_id, author_id, author_name, callsign, media_type, filename, url, lat, lon, note, now_iso),
            )
        return self.get_media_report(media_id)

    def get_media_report(self, media_id: str) -> dict | None:
        with self._conn() as c:
            row = c.execute('SELECT * FROM media_reports WHERE id=?', (media_id,)).fetchone()
        return dict(row) if row else None

    def list_media_reports(self, limit: int = 60) -> list[dict]:
        with self._conn() as c:
            rows = c.execute('SELECT * FROM media_reports ORDER BY created_at DESC LIMIT ?', (limit,)).fetchall()
        return [dict(r) for r in rows]

    def delete_media_report(self, media_id: str) -> bool:
        with self._conn() as c:
            cur = c.execute('DELETE FROM media_reports WHERE id=?', (media_id,))
            return cur.rowcount > 0

    def add_radio_message(
        self,
        channel_id: str,
        author_id: str,
        author_name: str,
        callsign: str | None,
        message_text: str,
        audio_url: str | None = None,
        audio_duration: float = 0,
        is_emergency: bool = False,
    ) -> dict:
        msg_id = f"msg_{uuid.uuid4().hex[:12]}"
        now_iso = datetime.now(timezone.utc).isoformat()
        with self._conn() as c:
            c.execute(
                'INSERT INTO radio_messages (id, channel_id, author_id, author_name, callsign, message_text, audio_url, audio_duration, is_emergency, created_at)'
                ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                (msg_id, channel_id, author_id, author_name, callsign, message_text, audio_url, audio_duration, 1 if is_emergency else 0, now_iso),
            )
        return self.get_radio_message(msg_id) or {}

    def get_radio_message(self, msg_id: str) -> dict | None:
        with self._conn() as c:
            row = c.execute('SELECT * FROM radio_messages WHERE id=?', (msg_id,)).fetchone()
        return dict(row) if row else None

    def list_radio_messages(self, channel_id: str, limit: int = 50) -> list[dict]:
        with self._conn() as c:
            rows = c.execute(
                'SELECT * FROM radio_messages WHERE channel_id=? ORDER BY created_at ASC LIMIT ?',
                (channel_id, limit),
            ).fetchall()
        return [dict(r) for r in rows]


def public_user(user: dict) -> dict:
    return {k: user[k] for k in ('id', 'username', 'display_name', 'callsign', 'unit_id', 'role')}


def public_unit(unit: dict | None) -> dict | None:
    if not unit:
        return None
    return {'id': unit['id'], 'name': unit['name'], 'echelon': unit['echelon'],
            'echelon_ko': ECHELON_KO.get(unit['echelon'], unit['echelon']),
            'callsign': unit['callsign'], 'parent_id': unit['parent_id']}
