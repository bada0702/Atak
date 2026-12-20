"""실시간 PTT(무전) — WebSocket 오디오 청크 중계와 망별 화자 잠금.

모든 송신은 각 연결의 송신 루프만 한다. 이 모듈은 연결별 deque 에 메시지를 쌓고
wake 이벤트로 송신 루프를 깨울 뿐, 소켓에 직접 쓰지 않는다.
"""
import base64
import binascii
import io
import logging
import re
import time
import wave
from collections import deque
from dataclasses import dataclass, field

log = logging.getLogger('gateway.ptt')

NET_RE = re.compile(r'^(unit|net):[A-Za-z0-9_-]{1,64}$')
MAX_RECORD_BYTES = 2 * 1024 * 1024  # 16 kHz PCM16 기준 약 64초
MIN_RECORD_S = 0.2
MAX_VIOLATIONS = 5
FORBIDDEN_MSG = '이 교신망에 접근할 수 없습니다'


def pcm16_wav(pcm: bytes, sample_rate: int) -> bytes:
    """PCM16 little-endian 모노를 WAV 로 감싼다."""
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm)
    return buf.getvalue()


def _now_ms() -> int:
    return int(time.time() * 1000)


@dataclass
class Floor:
    net_id: str
    session_id: str
    user: dict
    speaker: dict
    started: float
    started_at: int
    codec: str
    sample_rate: int
    record: bool
    pcm: bytearray = field(default_factory=bytearray)
    seq: int = 0
    recent: deque = field(default_factory=deque)  # (시각, 바이트)
    violations: int = 0


@dataclass
class _Client:
    session_id: str
    session: dict
    queue: deque
    wake: object
    held_net: str | None = None


class PttManager:
    def __init__(self, store, floor_timeout_s: float = 60.0, max_chunk_bytes: int = 64 * 1024,
                 max_chunks_per_sec: int = 12, max_bytes_per_sec: int = 128 * 1024, rate_window_s: float = 1.0,
                 max_queue: int = 64, on_recording=None, clock=time.monotonic):
        self.store = store
        self.floor_timeout_s = floor_timeout_s
        self.max_chunk_bytes = max_chunk_bytes
        self.max_chunks_per_sec = max_chunks_per_sec
        self.max_bytes_per_sec = max_bytes_per_sec
        self.rate_window_s = rate_window_s
        self.max_queue = max_queue
        self.on_recording = on_recording
        self.clock = clock
        self._clients: dict[str, _Client] = {}
        self.floors: dict[str, Floor] = {}

    # ── 세션 등록 ──
    def bind(self, session_id: str, session: dict, queue: deque, wake) -> None:
        self._clients[session_id] = _Client(session_id, session, queue, wake)

    def unbind(self, session_id: str) -> None:
        client = self._clients.pop(session_id, None)
        if client and client.held_net:
            floor = self.floors.get(client.held_net)
            if floor and floor.session_id == session_id:
                self._release(floor, 'disconnect')

    # ── 접근 권한 ──
    @staticmethod
    def valid_net(net_id) -> bool:
        return isinstance(net_id, str) and (net_id == 'all' or NET_RE.match(net_id) is not None)

    def can_access(self, user: dict, net_id: str) -> bool:
        if not self.valid_net(net_id):
            return False
        if net_id == 'all':
            return True
        kind, _, ident = net_id.partition(':')
        if kind == 'unit':
            return user.get('role') == 'admin' or bool(self.store.same_branch(user.get('unit_id'), ident))
        return bool(self.store.get_net(ident)) and bool(self.store.is_net_member(ident, user.get('id')))

    def speaker_info(self, user: dict) -> dict:
        unit = self.store.get_unit(user.get('unit_id')) if user.get('unit_id') else None
        return {'user_id': user.get('id'), 'username': user.get('username'),
                'display_name': user.get('display_name'),
                'callsign': user.get('callsign') or user.get('display_name'),
                'role': user.get('role'), 'unit_id': user.get('unit_id'),
                'unit_name': unit.get('name') if unit else None,
                'unit_callsign': unit.get('callsign') if unit else None}

    # ── 큐 ──
    def _enqueue(self, client: _Client, msg: dict) -> None:
        q = client.queue
        if len(q) >= self.max_queue:
            for i, item in enumerate(q):
                if item.get('op') == 'ptt_audio':
                    del q[i]
                    break
            else:
                if msg.get('op') == 'ptt_audio':
                    return  # 느린 단말 보호: 새 오디오를 버린다
                q.popleft()
        q.append(msg)
        client.wake.set()

    def _broadcast(self, net_id: str, msg: dict, exclude: str | None = None) -> None:
        for client in list(self._clients.values()):
            if client.session_id != exclude and self.can_access(client.session['user'], net_id):
                self._enqueue(client, msg)

    def _send(self, session_id: str, msg: dict) -> None:
        client = self._clients.get(session_id)
        if client:
            self._enqueue(client, msg)

    def _error(self, session_id: str, code: str, message: str, net_id=None) -> None:
        self._send(session_id, {'op': 'ptt_error', 'code': code, 'message': message,
                                'net_id': net_id if isinstance(net_id, str) else None})

    # ── 잠금 ──
    def _release(self, floor: Floor, reason: str) -> None:
        if self.floors.get(floor.net_id) is floor:
            del self.floors[floor.net_id]
        client = self._clients.get(floor.session_id)
        if client and client.held_net == floor.net_id:
            client.held_net = None
        pcm = bytes(floor.pcm)
        if (self.on_recording and floor.record and floor.codec == 'pcm16le'
                and len(pcm) >= floor.sample_rate * 2 * MIN_RECORD_S):
            try:
                self.on_recording(floor.user, floor.net_id, pcm16_wav(pcm, floor.sample_rate),
                                  len(pcm) / (2 * floor.sample_rate), floor.sample_rate)
            except Exception as e:
                log.warning('무전 기록 저장 실패: %s', e)
        self._broadcast(floor.net_id, self._state_msg(floor.net_id, None, reason))

    def _state_msg(self, net_id: str, floor: Floor | None, reason: str | None) -> dict:
        return {'op': 'ptt_state', 'net_id': net_id, 'state': 'tx' if floor else 'idle',
                'speaker': floor.speaker if floor else None,
                'started_at': floor.started_at if floor else None,
                'reason': reason, 'timeout_s': self.floor_timeout_s}

    def _remaining(self, floor: Floor, now: float) -> float:
        return max(0.0, self.floor_timeout_s - (now - floor.started))

    def expire(self, now: float | None = None) -> None:
        now = self.clock() if now is None else now
        for floor in list(self.floors.values()):
            if now - floor.started >= self.floor_timeout_s:
                self._release(floor, 'timeout')

    def tick(self, now: float | None = None) -> None:
        self.expire(now)

    def next_expiry(self, now: float | None = None) -> float | None:
        if not self.floors:
            return None
        now = self.clock() if now is None else now
        return min(self._remaining(f, now) for f in self.floors.values())

    def wait_timeout(self, default: float, now: float | None = None) -> float:
        nxt = self.next_expiry(now)
        return default if nxt is None else min(default, max(0.05, nxt))

    # ── 메시지 처리 ──
    def handle(self, session_id: str, msg: dict) -> None:
        try:
            client = self._clients.get(session_id)
            if client is None or not isinstance(msg, dict):
                return
            op = msg.get('op')
            if op == 'ptt_start':
                self._start(client, msg)
            elif op == 'ptt_audio':
                self._audio(client, msg)
            elif op == 'ptt_stop':
                self._stop(client, msg)
            elif op == 'ptt_sync':
                self._sync(client)
        except Exception:
            log.exception('ptt 처리 실패')

    def _check_net(self, client: _Client, msg: dict):
        """net_id 형식·접근을 확인한다. 통과하면 net_id, 아니면 오류를 보내고 None."""
        net_id = msg.get('net_id')
        if not self.valid_net(net_id):
            self._error(client.session_id, 'bad_net', '잘못된 교신망입니다', net_id)
            return None
        if not self.can_access(client.session['user'], net_id):
            self._error(client.session_id, 'forbidden', FORBIDDEN_MSG, net_id)
            return None
        return net_id

    def _start(self, client: _Client, msg: dict) -> None:
        self.expire()
        net_id = self._check_net(client, msg)
        if net_id is None:
            return
        sid = client.session_id
        held = self.floors.get(client.held_net) if client.held_net else None
        if held and held.net_id != net_id:
            self._release(held, 'preempted')
        current = self.floors.get(net_id)
        now = self.clock()
        if current and current.session_id == sid:
            self._send(sid, self._ok_msg(current))
            return
        if current:
            self._send(sid, {'op': 'ptt_busy', 'net_id': net_id, 'speaker': current.speaker,
                             'started_at': current.started_at, 'remaining_s': self._remaining(current, now)})
            return
        codec = msg.get('codec')
        codec = codec[:32] if isinstance(codec, str) and codec else 'pcm16le'
        rate = msg.get('sample_rate')
        rate = rate if rate in (8000, 16000) and not isinstance(rate, bool) else 16000
        user = dict(client.session['user'])
        floor = Floor(net_id, sid, user, self.speaker_info(user), now, _now_ms(), codec, rate,
                      bool(msg.get('record')))
        self.floors[net_id] = floor
        client.held_net = net_id
        self._send(sid, self._ok_msg(floor))
        self._broadcast(net_id, self._state_msg(net_id, floor, None))

    def _ok_msg(self, floor: Floor) -> dict:
        return {'op': 'ptt_ok', 'net_id': floor.net_id, 'speaker': floor.speaker,
                'started_at': floor.started_at, 'timeout_s': self.floor_timeout_s}

    def _stop(self, client: _Client, msg: dict) -> None:
        net_id = msg.get('net_id')
        floor = self.floors.get(net_id) if isinstance(net_id, str) else None
        if floor and floor.session_id == client.session_id:
            self._release(floor, 'stop')

    def _violation(self, floor: Floor, code: str, message: str) -> None:
        self._error(floor.session_id, code, message, floor.net_id)
        floor.violations += 1
        if floor.violations >= MAX_VIOLATIONS:
            self._release(floor, 'abuse')

    def _audio(self, client: _Client, msg: dict) -> None:
        self.expire()
        net_id = msg.get('net_id')
        sid = client.session_id
        floor = self.floors.get(net_id) if isinstance(net_id, str) else None
        if not floor or floor.session_id != sid:
            self._error(sid, 'not_speaker', '송신권이 없습니다', net_id)
            return
        data = msg.get('data')
        if not isinstance(data, str) or not data:
            self._violation(floor, 'bad_audio', '잘못된 오디오 데이터입니다')
            return
        # 디코딩 전에 크기부터 본다 (거대한 문자열을 디코딩하지 않는다)
        if len(data) > (self.max_chunk_bytes + 2) // 3 * 4:
            self._violation(floor, 'chunk_too_large', '오디오 청크가 너무 큽니다')
            return
        try:
            raw = base64.b64decode(data, validate=True)
        except (binascii.Error, ValueError, TypeError):
            raw = b''
        if not raw:
            self._violation(floor, 'bad_audio', '잘못된 오디오 데이터입니다')
            return
        if len(raw) > self.max_chunk_bytes:
            self._violation(floor, 'chunk_too_large', '오디오 청크가 너무 큽니다')
            return
        now = self.clock()
        recent = floor.recent
        while recent and now - recent[0][0] >= self.rate_window_s:
            recent.popleft()
        if len(recent) + 1 > self.max_chunks_per_sec or sum(b for _, b in recent) + len(raw) > self.max_bytes_per_sec:
            self._violation(floor, 'rate_limited', '오디오 전송이 너무 빠릅니다')
            return
        recent.append((now, len(raw)))
        floor.seq += 1
        if floor.record and floor.codec == 'pcm16le' and len(floor.pcm) + len(raw) <= MAX_RECORD_BYTES:
            floor.pcm += raw
        self._broadcast(net_id, {'op': 'ptt_audio', 'net_id': net_id, 'seq': floor.seq, 'from': floor.speaker,
                                 'data': data, 'size': len(raw), 'at': _now_ms()}, exclude=sid)

    def _sync(self, client: _Client) -> None:
        self.expire()
        now = self.clock()
        user = client.session['user']
        items = [{'net_id': f.net_id, 'speaker': f.speaker, 'started_at': f.started_at,
                  'remaining_s': self._remaining(f, now)}
                 for f in self.floors.values() if self.can_access(user, f.net_id)]
        self._enqueue(client, {'op': 'ptt_floors', 'items': items})
