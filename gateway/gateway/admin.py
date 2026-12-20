"""제대·사용자 관리 명령.

  python -m gateway.admin add-unit --id K2 --name "고속정 K-2" --echelon vessel --parent HAESONG --callsign "갈매기 1"
  python -m gateway.admin add-user --username k2 --name "K-2 정장" --unit K2 --role leader   (비밀번호는 입력 요청)
  python -m gateway.admin revoke --username k2      # 단말 분실: 발급된 토큰 모두 무효
  python -m gateway.admin seed-demo --password-stdin # 시안의 데모 편성(해송·K-2·K-3), 비밀번호는 8자 이상
  python -m gateway.admin set-role --username admin --role admin
  python -m gateway.admin list
"""
import argparse
import getpass
import secrets
import string
import sys

from .auth import hash_password
from .config import load
from .store import ECHELON_KO, ROLES, Store, StoreError

# 시안 02 작전 브리핑의 편성. 기함(HAESONG)은 전 해역 감시(None)로 설정하여 전체 표적을 표출.
DEMO_UNITS = [
    ('HAESONG', '기함', 'vessel', None, '해송', None),
    ('K2', '고속정 K-2', 'vessel', 'HAESONG', '갈매기 1', None),
    ('K3', '고속정 K-3', 'vessel', 'HAESONG', '갈매기 2', None),
    # 연안·도서 작전용 지상 제대 (해병 상륙·육군 해안경계)
    ('MAR1', '해병 수색소대', 'platoon', 'HAESONG', '독수리', None),
    ('ARMY1', '해안경계 중대', 'company', 'HAESONG', '백호', None),
]
DEMO_USERS = [
    ('admin', '관리자', 'HAESONG', '지휘관', 'admin'),
    ('haesong', '기함 작전관', 'HAESONG', '해송', 'leader'),
    ('k2', 'K-2 정장', 'K2', '갈매기 1', 'leader'),
    ('k3', 'K-3 정장', 'K3', '갈매기 2', 'leader'),
]


def random_password(length: int = 16) -> str:
    """무작위 초기 비밀번호 (영문 대소문자+숫자 — 셸·배치에서 따옴표 문제 없이 출력 가능)."""
    alphabet = string.ascii_letters + string.digits
    return ''.join(secrets.choice(alphabet) for _ in range(length))


def _password(args) -> str:
    if args.password_stdin:
        pw = sys.stdin.readline().rstrip('\r\n')
    else:
        pw = getpass.getpass('비밀번호: ')
        if pw != getpass.getpass('비밀번호 확인: '):
            raise StoreError('비밀번호가 서로 다릅니다')
    if len(pw) < 8:
        raise StoreError('비밀번호는 8자 이상이어야 합니다')
    return pw


def _ao(text: str | None):
    if not text:
        return None
    try:
        lat, lon, radius = (float(v) for v in text.split(','))
    except ValueError:
        raise StoreError('--ao 는 위도,경도,반경NM 형식입니다 (예: 37.4,125.97,30)')
    return lat, lon, radius


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog='python -m gateway.admin')
    sub = parser.add_subparsers(dest='cmd', required=True)

    p = sub.add_parser('add-unit')
    p.add_argument('--id', required=True)
    p.add_argument('--name', required=True)
    p.add_argument('--echelon', required=True, choices=list(ECHELON_KO))
    p.add_argument('--parent')
    p.add_argument('--callsign')
    p.add_argument('--ao', help='작전구역 위도,경도,반경NM — 없으면 상위 제대를 따른다')

    p = sub.add_parser('set-ao', help='작전구역 변경 (--clear 면 상위 제대를 따름, 최상위면 전체)')
    p.add_argument('--id', required=True)
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument('--ao')
    g.add_argument('--clear', action='store_true')

    p = sub.add_parser('add-user')
    p.add_argument('--username', required=True)
    p.add_argument('--name', required=True)
    p.add_argument('--unit', required=True)
    p.add_argument('--callsign')
    p.add_argument('--role', default='member', choices=list(ROLES))
    p.add_argument('--password-stdin', action='store_true')

    p = sub.add_parser('set-role', help='역할 변경 (member 대원 · leader 지휘자 · admin 관리자)')
    p.add_argument('--username', required=True)
    p.add_argument('--role', required=True, choices=list(ROLES))
    for name in ('revoke', 'disable', 'enable'):
        sub.add_parser(name).add_argument('--username', required=True)
    p = sub.add_parser('passwd')
    p.add_argument('--username', required=True)
    p.add_argument('--password-stdin', action='store_true')
    p = sub.add_parser('seed-demo', help='데모 편성과 계정 4개(admin·haesong·k2·k3)를 같은 비밀번호로 만든다')
    p.add_argument('--password-stdin', action='store_true')
    p.add_argument('--random-password', action='store_true',
                   help='무작위 16자 비밀번호를 만들어 한 번만 출력한다 (약한 기본 비밀번호 금지)')
    sub.add_parser('list')

    args = parser.parse_args(argv)
    store = Store(load().data_dir / 'mobile.db')
    try:
        if args.cmd == 'add-unit':
            u = store.add_unit(args.id, args.name, args.echelon, args.parent, args.callsign, _ao(args.ao))
            print(f'제대 추가: {u["id"]} {u["name"]} ({ECHELON_KO[u["echelon"]]})')
        elif args.cmd == 'set-ao':
            u = store.set_ao(args.id, None if args.clear else _ao(args.ao))
            print(f'{u["id"]}: 작전구역 ' + (f'{u["ao_lat"]},{u["ao_lon"]} 반경 {u["ao_radius_nm"]}NM'
                                            if u['ao_radius_nm'] else '없음 (상위 제대 또는 전체)'))
        elif args.cmd == 'add-user':
            u = store.add_user(args.username, args.name, args.unit, hash_password(_password(args)),
                               args.callsign, args.role)
            print(f'사용자 추가: {u["username"]} → {u["unit_id"]}')
        elif args.cmd == 'set-role':
            store.set_role(args.username, args.role)
            print(f'{args.username}: 역할 {args.role}')
        elif args.cmd == 'revoke':
            store.revoke_tokens(args.username)
            print(f'{args.username}: 발급된 토큰을 모두 무효로 했습니다 (30초 안에 접속이 끊깁니다)')
        elif args.cmd in ('disable', 'enable'):
            store.set_active(args.username, args.cmd == 'enable')
            print(f'{args.username}: {"사용" if args.cmd == "enable" else "정지"}')
        elif args.cmd == 'passwd':
            store.set_password(args.username, hash_password(_password(args)))
            print(f'{args.username}: 비밀번호를 바꾸고 기존 토큰을 무효로 했습니다')
        elif args.cmd == 'seed-demo':
            pw = random_password() if args.random_password else _password(args)
            pw_hash = hash_password(pw)
            for unit in DEMO_UNITS:
                if not store.get_unit(unit[0]):
                    store.add_unit(*unit)
            for username, name, unit_id, callsign, role in DEMO_USERS:
                if not store.get_user_by_username(username):
                    store.add_user(username, name, unit_id, pw_hash, callsign, role)
            print('데모 편성: ' + ', '.join(u[0] for u in DEMO_UNITS) + ' · 계정: ' + ', '.join(u[0] for u in DEMO_USERS))
            if args.random_password:
                print(f'초기 비밀번호: {pw}  (지금 한 번만 표시됩니다 — 로그인 후 반드시 바꾸세요)')
        elif args.cmd == 'list':
            for u in store.list_units():
                ao = f' AO {u["ao_lat"]},{u["ao_lon"]} r{u["ao_radius_nm"]}NM' if u['ao_radius_nm'] else ''
                print(f'[제대] {u["id"]:<10} {u["name"]} ({ECHELON_KO[u["echelon"]]}) 상위={u["parent_id"] or "-"}{ao}')
            for u in store.list_users():
                print(f'[사용자] {u["username"]:<10} {u["display_name"]} · {u["unit_id"]} · {u["role"]}'
                      f'{"" if u["active"] else " · 정지"}')
    except StoreError as e:
        print(f'오류: {e}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
