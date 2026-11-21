"""ATHENA 본체 WebSocket(/ws) 수신 클라이언트 + v4 직접 연동 폴백.

1) ATHENA 본체(5001)가 켜져 있으면 wss://127.0.0.1:5001/ws 로 실시간 수신.
2) ATHENA 본체(5001)가 꺼져 있으면 D:\\개발\\athena_v4 DB/모듈을 직접 읽어
   DB 의 표적을 주기적으로 다시 읽어 공급한다 (위치를 추측해 움직이지 않는다).
"""
import asyncio
import json
import logging
import ssl
import time

import websockets

from .direct import DirectProvider
from .targets import TargetBook

log = logging.getLogger('gateway.upstream')
DIRECT_POLL_S = 3.0
MCAST_FRESH_S = 30.0  # 이 시간 안에 멀티캐스트를 받았으면 ATHENA 와 연결된 것으로 본다


class Upstream:
    def __init__(self, ws_url: str, verify_tls: bool, book: TargetBook, direct: DirectProvider | None = None):
        self.ws_url = ws_url
        self.verify_tls = verify_tls
        self.book = book
        self.direct = direct
        self.connected = False
        self.upstream_connected = False
        self.source = 'none'
        self.alert_level = 'GREEN'
        self.last_message_at = 0.0
        self.last_mcast_at = 0.0
        self.status_version = 0
        self._ws = None                    # 지금 열린 본체 WebSocket (주소를 바꾸면 닫고 새로 연결)
        self._wake: asyncio.Event | None = None

    def _set_status(self, connected: bool, source: str) -> None:
        changed = False
        if self.connected != connected:
            self.connected = connected
            changed = True
        if self.source != source:
            self.source = source
            changed = True
        if changed:
            self.status_version += 1

    def status(self) -> dict:
        return {
            'connected': self.connected,
            'source': self.source,
            'alert_level': self.alert_level,
            'last_message_age_s': round(time.time() - self.last_message_at, 1) if self.last_message_at else None,
        }

    def handle(self, message) -> None:
        if not isinstance(message, dict):
            return
        self.last_message_at = time.time()
        action = message.get('action')
        if action == 'targets_update':
            self.book.replace_all(message.get('data'))
        elif action in ('upsert', 'update') and isinstance(message.get('target'), dict):
            self.book.upsert(message['target'])
        elif action == 'delete':
            tid = message.get('id') or message.get('target_id')
            if tid:
                self.book.delete(tid)
        elif action == 'alert_level':
            level = (message.get('data') or {}).get('level')
            if level and level != self.alert_level:
                self.alert_level = level
                self.status_version += 1

    async def reconfigure(self, ws_url: str, verify_tls: bool) -> None:
        """본체 주소·인증서 검증을 바꾸고 바로 다시 연결한다 (재시도 대기도 건너뛴다)."""
        if ws_url == self.ws_url and verify_tls == self.verify_tls:
            return
        self.ws_url, self.verify_tls = ws_url, verify_tls
        log.info('ATHENA 본체 주소 변경: %s', ws_url)
        ws = self._ws
        if ws is not None:
            try:
                await ws.close()
            except Exception:  # 이미 끊긴 연결
                pass
        if self._wake is not None:
            self._wake.set()

    def _ssl_context(self):
        if not self.ws_url.startswith('wss://'):
            return None
        ctx = ssl.create_default_context()
        if not self.verify_tls:
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        return ctx

    async def run(self) -> None:
        ws_task = asyncio.create_task(self._ws_loop())
        direct_task = asyncio.create_task(self._direct_worker_loop()) if self.direct else None
        try:
            tasks = [ws_task] + ([direct_task] if direct_task else [])
            await asyncio.gather(*tasks)
        except asyncio.CancelledError:
            ws_task.cancel()
            if direct_task:
                direct_task.cancel()
            raise

    async def _ws_loop(self) -> None:
        backoff = 1.0
        self._wake = asyncio.Event()
        while True:
            self._wake.clear()
            url = self.ws_url
            try:
                async with websockets.connect(
                    url, ssl=self._ssl_context(), max_size=None, open_timeout=10, ping_interval=20,
                ) as ws:
                    self._ws = ws
                    if url != self.ws_url:  # 연결하는 사이 주소가 바뀌었다
                        continue
                    log.info('ATHENA v4 본체 WebSocket 연결 성공: %s', self.ws_url)
                    self.upstream_connected = True
                    self._set_status(True, 'upstream')
                    backoff = 1.0
                    async for raw in ws:
                        try:
                            self.handle(json.loads(raw))
                        except (ValueError, TypeError):
                            continue
            except asyncio.CancelledError:
                raise
            except Exception as e:
                if self.upstream_connected:
                    log.warning('ATHENA 본체 연결 끊김 (%s), %.0f초 뒤 재시도', type(e).__name__, backoff)
                self.upstream_connected = False
                # Direct provider 가 있으면 direct 모드로 전환
                if self.direct and self.direct.is_available:
                    self._set_status(True, 'direct')
                elif time.time() - self.last_mcast_at < MCAST_FRESH_S:
                    self._set_status(True, 'multicast')
                else:
                    self._set_status(False, 'disconnected')
            finally:
                self._ws = None
            if self._wake.is_set():  # 주소를 바꿨다: 기다리지 않고 바로 새 주소로
                backoff = 1.0
                continue
            try:
                await asyncio.wait_for(self._wake.wait(), backoff)
                backoff = 1.0
            except asyncio.TimeoutError:
                backoff = min(backoff * 2, 10.0)

    async def _direct_worker_loop(self) -> None:
        """본체 WebSocket 이 연결되지 않았을 때, DB에서 실제 표적을 읽어 실시간 갱신."""
        # 시작 즉시 DB에서 표적 로드
        if self.direct and self.direct.is_available:
            try:
                init_targets = await asyncio.to_thread(self.direct.get_targets)
                if init_targets:
                    self.book.replace_all(init_targets)
                    self.last_message_at = time.time()
                    self._set_status(True, 'direct')
                    log.info('ATHENA v4 직접 연동으로 표적 %d개 즉시 로드 완료', len(init_targets))
            except Exception as e:
                log.error('초기 표적 로드 오류: %s', e)

        # 본체가 꺼져 있으면 DB 를 주기적으로 다시 읽는다. 위치를 추측해 움직이지 않는다
        # (관측되지 않은 위치를 관측값처럼 보여 주면 안 된다).
        while True:
            try:
                if not self.upstream_connected and self.direct and self.direct.is_available:
                    targets = await asyncio.to_thread(self.direct.get_targets)
                    if targets:
                        self.book.replace_all(targets)
                        self.last_message_at = time.time()
                        self._set_status(True, 'direct')
                await asyncio.sleep(DIRECT_POLL_S)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log.error('Direct worker 루프 오류: %s', e)
                await asyncio.sleep(2.0)
