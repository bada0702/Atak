"""실행: python -m gateway [--port 5101]

휴대폰 브라우저는 HTTPS 에서만 GPS 를 쓸 수 있다. MOBILE_TLS_CERT / MOBILE_TLS_KEY 로 인증서를 지정한다.
"""
import argparse
import logging
import os
import sys

# Windows asyncio Proactor SSL 연결 종료 시 10054 예외 로그 억제
if sys.platform == 'win32':
    try:
        from asyncio.proactor_events import _ProactorBasePipeTransport
        _orig_call_connection_lost = _ProactorBasePipeTransport._call_connection_lost
        def _silenced_call_connection_lost(self, exc):
            try:
                _orig_call_connection_lost(self, exc)
            except ConnectionResetError:
                pass
        _ProactorBasePipeTransport._call_connection_lost = _silenced_call_connection_lost
    except Exception:
        pass

import uvicorn
from pathlib import Path

from .app import create_app
from .config import load


def main() -> None:
    parser = argparse.ArgumentParser(description='ATHENA 모바일 게이트웨이')
    parser.add_argument('--host', default=os.environ.get('MOBILE_HOST', '0.0.0.0'))
    parser.add_argument('--port', type=int, default=int(os.environ.get('MOBILE_PORT', '5101')))
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(name)s %(message)s')

    settings = load()
    cert, key = os.environ.get('MOBILE_TLS_CERT'), os.environ.get('MOBILE_TLS_KEY')
    if not (cert and key):
        # ATHENA v4 인증서 자동 탐색 (존재 시 HTTPS 적용)
        for cand in [
            settings.app_dist.parent.parent.parent / 'athena_v4' / 'backend_new' / 'certs',
            Path('D:/개발/athena_v4/backend_new/certs'),
        ]:
            c_file, k_file = cand / 'cert.pem', cand / 'key.pem'
            if c_file.exists() and k_file.exists():
                cert, key = str(c_file), str(k_file)
                break

    print(f'ATHENA: {settings.athena_url} · 데이터: {settings.data_dir} · '
          f'{"HTTPS" if cert else "HTTP (휴대폰 GPS 사용 불가, 인증서 지정 필요)"} :{args.port}')
    uvicorn.run(create_app(settings), host=args.host, port=args.port,
                ssl_certfile=cert, ssl_keyfile=key, log_level='info')


if __name__ == '__main__':
    main()
