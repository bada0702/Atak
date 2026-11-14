"""ATHENA 본체 WebSocket(/ws) 수신 클라이언트 + v4 직접 연동 폴백.

1) ATHENA 본체(5001)가 켜져 있으면 wss://127.0.0.1:5001/ws 로 실시간 수신.
2) ATHENA 본체(5001)가 꺼져 있으면 D:\\개발\\athena_v4 DB/모듈을 직접 읽어
   실제 표적 25개를 공급하고 전술 항적을 실시간 시뮬레이션.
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
        self.status_version = 0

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
        while True:
            try:
                async with websockets.connect(
                    self.ws_url, ssl=self._ssl_context(), max_size=None, open_timeout=10, ping_interval=20,
                ) as ws:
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
                else:
                    self._set_status(False, 'disconnected')
            await asyncio.sleep(backoff)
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

        last_db_fetch = time.monotonic()
        last_step = time.monotonic()
        while True:
            try:
                now = time.monotonic()
                dt = min(2.0, max(0.1, now - last_step))
                last_step = now

                if not self.upstream_connected and self.direct and self.direct.is_available:
                    # 5초마다 DB에서 최신 표적 목록 재조회
                    if now - last_db_fetch >= 5.0:
                        targets = await asyncio.to_thread(self.direct.get_targets)
                        if targets:
                            self.book.replace_all(targets)
                            self.last_message_at = time.time()
                            self._set_status(True, 'direct')
                        last_db_fetch = now
                    else:
                        # 1초마다 침로/속력에 따른 미세 전술 궤적 이동
                        updated = await asyncio.to_thread(self.direct.step_targets_motion, dt)
                        if updated:
                            for t in updated:
                                self.book.upsert(t)
                            self.last_message_at = time.time()

                await asyncio.sleep(1.0)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log.error('Direct worker 루프 오류: %s', e)
                await asyncio.sleep(2.0)
