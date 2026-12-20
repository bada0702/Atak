"""ATHENA 서버 연결 설정 (관리자 대시보드에서 바꾼다).

환경변수(config.load)가 기본값이고, 관리자가 저장한 값은 데이터 폴더의 athena.json 에 두어 재시작해도 유지한다.
저장하면 게이트웨이를 다시 켜지 않고 바로 적용한다 (본체 WebSocket 재연결, HTTP 중계 주소 교체).
"""
import ipaddress
import json
import logging
from pathlib import Path
from urllib.parse import urlsplit

FILE = 'athena.json'
FIELDS = ('athena_url', 'athena_verify_tls', 'ollama_url', 'ai_model', 'ai_timeout_s')
log = logging.getLogger(__name__)


class ConfigError(ValueError):
    pass


def _url(value, name: str, allow_empty: bool = False) -> str:
    s = str(value or '').strip().rstrip('/')
    if not s and allow_empty:
        return ''
    parts = urlsplit(s)
    if parts.scheme not in ('http', 'https') or not parts.hostname:
        raise ConfigError(f'{name} 는 http:// 또는 https:// 로 시작하는 주소여야 합니다 (예: https://127.0.0.1:5001)')
    try:
        parts.port  # noqa: B018  (포트가 숫자가 아니면 ValueError)
    except ValueError as e:
        raise ConfigError(f'{name} 의 포트가 올바르지 않습니다') from e
    if parts.query or parts.fragment:
        raise ConfigError(f'{name} 에는 ?·# 를 넣지 않습니다')
    return s


# AI 참모(Ollama) 주소는 이 서버가 자기 자신/사내망에만 닿게 한다 — 외부 URL 로 바꾸면 상황 자료가 밖으로 나간다
_LOCAL_V4 = tuple(ipaddress.ip_network(n) for n in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8'))
_LOCAL_V6 = ipaddress.ip_network('fc00::/7')


def _local_ai_url(value) -> str:
    s = _url(value, 'AI(Ollama) 주소', allow_empty=True)
    if not s:
        return ''
    parts = urlsplit(s)
    if parts.username or parts.password:
        raise ConfigError('AI(Ollama) 주소에는 사용자·비밀번호를 넣지 않습니다')
    host = (parts.hostname or '').strip('[]').lower()
    if host == 'localhost':
        return s
    try:
        ip = ipaddress.ip_address(host)
    except ValueError as e:
        raise ConfigError('AI(Ollama) 주소는 localhost 또는 로컬·사설 IP(127.0.0.1, 10.x, 172.16~31.x, 192.168.x)만 받습니다') from e
    local = any(ip in net for net in _LOCAL_V4) if isinstance(ip, ipaddress.IPv4Address) \
        else (ip.is_loopback or ip in _LOCAL_V6)
    if not local:
        raise ConfigError('AI(Ollama) 주소는 로컬·사설 IP만 받습니다 (상황 자료가 외부로 나가지 않게)')
    return s


def validate(raw: dict) -> dict:
    """받은 값 중 아는 칸만 검사해 돌려준다 (빠진 칸은 그대로 두라는 뜻)."""
    if not isinstance(raw, dict):
        raise ConfigError('설정은 객체여야 합니다')
    out: dict = {}
    if 'athena_url' in raw:
        out['athena_url'] = _url(raw['athena_url'], 'ATHENA 주소')
    if 'athena_verify_tls' in raw:
        out['athena_verify_tls'] = bool(raw['athena_verify_tls'])
    if 'ollama_url' in raw:
        out['ollama_url'] = _local_ai_url(raw['ollama_url'])
    if 'ai_model' in raw:
        model = str(raw['ai_model'] or '').strip()
        if not model or len(model) > 80 or any(c.isspace() for c in model):
            raise ConfigError('AI 모델 이름이 올바르지 않습니다 (예: exaone3.5:2.4b)')
        out['ai_model'] = model
    if 'ai_timeout_s' in raw:
        try:
            t = float(raw['ai_timeout_s'])
        except (TypeError, ValueError) as e:
            raise ConfigError('AI 응답 대기 시간은 숫자여야 합니다') from e
        if not 5 <= t <= 600:
            raise ConfigError('AI 응답 대기 시간은 5 ~ 600초 사이여야 합니다')
        out['ai_timeout_s'] = t
    return out


def load(data_dir: Path) -> dict:
    """저장된 설정 (없거나 깨졌으면 빈 dict → 환경변수 기본값)."""
    try:
        raw = json.loads((Path(data_dir) / FILE).read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}
    except (ValueError, OSError) as e:
        log.warning('ATHENA 서버 설정을 읽지 못해 기본값을 씁니다: %s', e)
        return {}
    try:
        return validate(raw)
    except ConfigError as e:
        # 옛 설정에 외부 AI 주소가 들어 있어도 나머지 설정(ATHENA 주소 등)은 살린다
        if isinstance(raw, dict) and 'ollama_url' in raw:
            try:
                out = validate({k: v for k, v in raw.items() if k != 'ollama_url'})
                log.warning('저장된 AI 주소가 허용 범위가 아니어서 무시합니다: %s', e)
                return out
            except ConfigError:
                pass
        log.warning('ATHENA 서버 설정을 읽지 못해 기본값을 씁니다: %s', e)
        return {}


def save(data_dir: Path, cfg: dict) -> None:
    path = Path(data_dir) / FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(FILE + '.tmp')
    tmp.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding='utf-8')
    tmp.replace(path)


def clear(data_dir: Path) -> None:
    (Path(data_dir) / FILE).unlink(missing_ok=True)
