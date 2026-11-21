"""게이트웨이 동시 접속 부하 테스트.

가상 단말 N개가 WebSocket 으로 붙어 위치를 주기적으로 보내고(실제 앱처럼 GPS 갱신마다 'pos'),
다른 단말의 위치가 도착하기까지 걸린 시간(송신→수신 지연)을 단계별로 잰다.

- 실제 데이터(data/mobile.db)는 건드리지 않는다: 임시 폴더에 DB·가상 사용자를 만들고,
  가짜 ATHENA(tools/fake_athena.py)와 게이트웨이를 별도 프로세스로 띄운 뒤 끝나면 지운다.
- 서버 CPU 사용률은 /proc 에서 읽는다 (Linux 전용, 다른 OS 에서는 '-' 로 표시).
- 클라이언트도 파이썬이라 부하가 크면 클라이언트가 먼저 밀릴 수 있어 여러 프로세스로 나눠 돌린다.

실행 (gateway 폴더에서):
  .venv/bin/python tools/loadtest.py --users 25,50,100,200 --duration 30
"""
import argparse
import asyncio
import json
import multiprocessing as mp
import os
import random
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx
import websockets

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from gateway.auth import hash_password  # noqa: E402
from gateway.store import Store  # noqa: E402

PASSWORD = 'loadtest-pw-1'
AO = (37.402, 125.977, 30)  # fake_athena 시나리오 해역 (가상 좌표)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def wait_port(port: int, timeout: float = 20) -> None:
    end = time.time() + timeout
    while time.time() < end:
        with socket.socket() as s:
            if s.connect_ex(('127.0.0.1', port)) == 0:
                return
        time.sleep(0.2)
    raise RuntimeError(f'포트 {port} 가 열리지 않았습니다')


def cpu_seconds(pid: int) -> float | None:
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
        return (int(fields[11]) + int(fields[12])) / os.sysconf('SC_CLK_TCK')  # utime + stime
    except (OSError, IndexError, ValueError):
        return None


# ── 가상 단말 (자식 프로세스) ──
async def client(url: str, token: str, uid: str, interval: float, start_at: float, measure_from: float,
                 end_at: float, stat: dict) -> None:
    lat, lon = AO[0] + random.uniform(-0.1, 0.1), AO[1] + random.uniform(-0.1, 0.1)
    try:
        async with websockets.connect(url, max_size=None, open_timeout=30) as ws:
            await ws.send(json.dumps({'op': 'auth', 'token': token, 'profile': 'lte'}))
            await ws.send('{"op":"sync","since":0}')
            stat['connected'] += 1

            async def sender():
                nonlocal lat
                await asyncio.sleep(max(0.0, start_at - time.time()) + random.uniform(0, interval))
                while time.time() < end_at:
                    lat += 0.0002  # 약 20 m 이동 → 궤적 기록도 실제처럼 일어난다
                    sent_ms = int(time.time() * 1000)
                    await ws.send(f'{{"op":"pos","lat":{lat:.6f},"lon":{lon:.6f},"accuracy":5,'
                                  f'"symbol":"t{sent_ms}"}}')
                    await asyncio.sleep(interval)

            task = asyncio.create_task(sender())
            while True:
                left = end_at + 2 - time.time()
                if left <= 0:
                    break
                try:
                    raw = await asyncio.wait_for(ws.recv(), timeout=left)
                except asyncio.TimeoutError:
                    break
                now = time.time()
                if now < measure_from or now > end_at:
                    continue
                msg = json.loads(raw)
                stat['msgs'] += 1
                if msg.get('op') == 'pos':
                    for p in msg['list']:
                        sym = p.get('symbol') or ''
                        if p['user_id'] != uid and sym.startswith('t'):
                            stat['lat'].append(now * 1000 - int(sym[1:]))
            task.cancel()
    except Exception as e:  # 접속 실패·끊김도 결과로 센다
        stat['errors'].append(type(e).__name__)


def client_proc(url: str, creds: list, interval: float, start_at: float, measure_from: float,
                end_at: float, out: mp.Queue) -> None:
    stat = {'connected': 0, 'msgs': 0, 'lat': [], 'errors': []}

    async def main():
        await asyncio.gather(*(client(url, t, u, interval, start_at, measure_from, end_at, stat)
                               for t, u in creds))
    asyncio.run(main())
    out.put(stat)


# ── 진행 ──
def seed(data_dir: Path, n: int) -> None:
    store = Store(data_dir / 'mobile.db')
    store.add_unit('LT', '부하시험 제대', 'vessel', callsign='시험', ao=AO)
    pw = hash_password(PASSWORD)  # scrypt 는 느리므로 한 번만 만들어 모두 같이 쓴다
    for i in range(n):
        store.add_user(f'lt{i:04d}', f'시험 {i}', 'LT', pw, f'시험 {i}', 'member')


async def login_all(base: str, n: int) -> list[tuple[str, str]]:
    sem = asyncio.Semaphore(8)
    async with httpx.AsyncClient(base_url=base, timeout=60) as http:
        async def one(i):
            async with sem:
                r = await http.post('/api/auth/login', json={'username': f'lt{i:04d}', 'password': PASSWORD})
                r.raise_for_status()
                body = r.json()
                return body['token'], body['user']['id']
        return await asyncio.gather(*(one(i) for i in range(n)))


def pct(values: list[float], p: float) -> float:
    if not values:
        return float('nan')
    values = sorted(values)
    return values[min(len(values) - 1, int(len(values) * p))]


def run_step(url: str, creds: list, procs: int, interval: float, duration: float, warmup: float,
             server_pid: int) -> dict:
    start_at = time.time() + 3 + len(creds) * 0.02  # 접속이 다 붙을 시간
    measure_from = start_at + warmup
    end_at = measure_from + duration
    out: mp.Queue = mp.Queue()
    chunks = [creds[i::procs] for i in range(procs)]
    ps = [mp.Process(target=client_proc, args=(url, c, interval, start_at, measure_from, end_at, out))
          for c in chunks if c]
    for p in ps:
        p.start()
    time.sleep(max(0.0, measure_from - time.time()))
    cpu0, t0 = cpu_seconds(server_pid), time.time()
    time.sleep(max(0.0, end_at - time.time()))
    cpu1, t1 = cpu_seconds(server_pid), time.time()
    stats = [out.get(timeout=duration + 120) for _ in ps]
    for p in ps:
        p.join(timeout=10)
    lat = [v for s in stats for v in s['lat']]
    errors = [e for s in stats for e in s['errors']]
    n = len(creds)
    return {
        'users': n,
        'connected': sum(s['connected'] for s in stats),
        'errors': len(errors), 'error_kinds': sorted(set(errors)),
        'cpu': (cpu1 - cpu0) / (t1 - t0) * 100 if cpu0 is not None and cpu1 is not None else None,
        'msgs_s': sum(s['msgs'] for s in stats) / duration,
        # 이론상 받아야 할 위치 수 대비 실제 받은 비율 (누락·처리 밀림 확인)
        'delivery': len(lat) / max(1, n * (n - 1) * duration / interval),
        'p50': statistics.median(lat) if lat else float('nan'),
        'p95': pct(lat, 0.95), 'p99': pct(lat, 0.99), 'max': max(lat) if lat else float('nan'),
    }


def main() -> None:
    ap = argparse.ArgumentParser(description='게이트웨이 동시 접속 부하 테스트')
    ap.add_argument('--users', default='25,50,100,200', help='단계별 동시 접속 수 (쉼표 구분)')
    ap.add_argument('--duration', type=float, default=30, help='단계별 측정 시간(초)')
    ap.add_argument('--warmup', type=float, default=5, help='측정 전 예열 시간(초)')
    ap.add_argument('--interval', type=float, default=1.05,
                    help='단말별 위치 전송 간격(초). 서버 최소 간격 1초보다 조금 길게 둔다')
    ap.add_argument('--procs', type=int, default=max(1, (os.cpu_count() or 2) - 1), help='클라이언트 프로세스 수')
    args = ap.parse_args()
    steps = [int(x) for x in args.users.split(',')]

    tmp = Path(tempfile.mkdtemp(prefix='athena-loadtest-'))
    py = sys.executable
    children: list[subprocess.Popen] = []
    try:
        seed(tmp, max(steps))
        fa_port, gw_port = free_port(), free_port()
        log = open(tmp / 'server.log', 'w')
        children.append(subprocess.Popen([py, 'tools/fake_athena.py', '--port', str(fa_port),
                                          '--map-dir', str(tmp / 'nomap')], cwd=ROOT, stdout=log, stderr=log))
        env = {**os.environ, 'MOBILE_DATA_DIR': str(tmp), 'ATHENA_URL': f'http://127.0.0.1:{fa_port}',
               'MOBILE_DEM_DIR': str(tmp / 'nodem'), 'MOBILE_APP_DIST': str(tmp / 'nodist'),
               'MOBILE_TLS_CERT': '', 'MOBILE_TLS_KEY': '', 'OLLAMA_URL': ''}
        gw = subprocess.Popen([py, '-m', 'gateway', '--host', '127.0.0.1', '--port', str(gw_port)],
                              cwd=ROOT, env=env, stdout=log, stderr=log)
        children.append(gw)
        wait_port(fa_port)
        wait_port(gw_port)
        time.sleep(2)  # 게이트웨이가 가짜 ATHENA 표적을 받을 시간

        print(f'가상 사용자 {max(steps)}명 로그인 중...', flush=True)
        creds = asyncio.run(login_all(f'http://127.0.0.1:{gw_port}', max(steps)))
        url = f'ws://127.0.0.1:{gw_port}/ws'
        print(f'위치 전송 간격 {args.interval}s, 단계별 {args.duration:.0f}s 측정, 클라이언트 프로세스 {args.procs}개\n')
        print(f'{"접속":>5} {"성공":>5} {"오류":>4} {"서버CPU":>7} {"수신msg/s":>9} {"전달률":>6} '
              f'{"p50ms":>7} {"p95ms":>7} {"p99ms":>7} {"maxms":>7}')
        for n in steps:
            r = run_step(url, creds[:n], args.procs, args.interval, args.duration, args.warmup, gw.pid)
            cpu = f'{r["cpu"]:.0f}%' if r['cpu'] is not None else '-'
            print(f'{r["users"]:>5} {r["connected"]:>5} {r["errors"]:>4} {cpu:>7} {r["msgs_s"]:>9.0f} '
                  f'{r["delivery"] * 100:>5.0f}% {r["p50"]:>7.0f} {r["p95"]:>7.0f} {r["p99"]:>7.0f} {r["max"]:>7.0f}'
                  + (f'  {r["error_kinds"]}' if r['errors'] else ''), flush=True)
            if gw.poll() is not None:
                print('게이트웨이가 종료되었습니다. 로그:', tmp / 'server.log')
                break
            time.sleep(3)  # 이전 단계 연결 정리
    finally:
        for c in children:
            c.terminate()
        for c in children:
            try:
                c.wait(timeout=10)
            except subprocess.TimeoutExpired:
                c.kill()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    main()
