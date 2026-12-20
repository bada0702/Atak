"""비밀번호 해시와 접속 토큰. 표준 라이브러리만 쓴다 (폐쇄망 설치 부담 최소화).

토큰은 HMAC-SHA256 서명 `본문.서명` 형식이고, 본문에 사용자 ID·토큰 버전·만료 시각을 담는다.
단말을 잃어버리면 사용자의 토큰 버전을 올려 이미 발급된 토큰을 모두 무효로 만든다.
"""
import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from pathlib import Path

_SCRYPT = {'n': 2 ** 14, 'r': 8, 'p': 1, 'dklen': 32}


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.scrypt(password.encode('utf-8'), salt=salt, **_SCRYPT)
    return f'scrypt${salt.hex()}${digest.hex()}'


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, salt, digest = stored.split('$')
        if algo != 'scrypt':
            return False
        calc = hashlib.scrypt(password.encode('utf-8'), salt=bytes.fromhex(salt), **_SCRYPT)
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(calc.hex(), digest)


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + '=' * (-len(text) % 4))


class TokenSigner:
    def __init__(self, secret: bytes, ttl_s: int):
        self._secret = secret
        self.ttl_s = ttl_s

    def _sign(self, body: str) -> str:
        return _b64(hmac.new(self._secret, body.encode('ascii'), hashlib.sha256).digest())

    def issue(self, user_id: str, token_version: int, now: float | None = None) -> str:
        now = time.time() if now is None else now
        # jti: 토큰마다 다른 식별자 — 갱신(회전) 때 이전 토큰만 콕 집어 폐기할 수 있게 한다
        payload = {'sub': user_id, 'ver': token_version, 'exp': int(now + self.ttl_s), 'jti': secrets.token_urlsafe(12)}
        body = _b64(json.dumps(payload, separators=(',', ':')).encode('utf-8'))
        return f'{body}.{self._sign(body)}'

    def verify(self, token: str, now: float | None = None) -> dict | None:
        """서명·만료가 맞으면 본문을, 아니면 None. 사용자 상태(비활성·버전)는 호출자가 본다."""
        if not isinstance(token, str) or token.count('.') != 1:
            return None
        body, sig = token.split('.')
        if not hmac.compare_digest(sig, self._sign(body)):
            return None
        try:
            payload = json.loads(_unb64(body))
        except (ValueError, UnicodeDecodeError):
            return None
        now = time.time() if now is None else now
        if not isinstance(payload, dict) or payload.get('exp', 0) <= now:
            return None
        return payload


def load_secret(path: Path) -> bytes:
    """서명 키. 없으면 만든다. 키를 지우면 모든 단말이 다시 로그인해야 한다."""
    if path.exists():
        return path.read_bytes()
    path.parent.mkdir(parents=True, exist_ok=True)
    secret = secrets.token_bytes(32)
    path.write_bytes(secret)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return secret


class LoginThrottle:
    """같은 계정·주소로 연속 실패하면 잠시 막는다 (무차별 대입 방지)."""

    def __init__(self, max_failures: int = 5, lock_s: float = 60.0):
        self.max_failures = max_failures
        self.lock_s = lock_s
        self._fails: dict[tuple, tuple[int, float]] = {}

    def locked_for(self, key: tuple, now: float | None = None) -> float:
        now = time.time() if now is None else now
        count, until = self._fails.get(key, (0, 0.0))
        return max(0.0, until - now) if count >= self.max_failures else 0.0

    def failed(self, key: tuple, now: float | None = None) -> None:
        now = time.time() if now is None else now
        count, _ = self._fails.get(key, (0, 0.0))
        count += 1
        self._fails[key] = (count, now + self.lock_s if count >= self.max_failures else 0.0)

    def succeeded(self, key: tuple) -> None:
        self._fails.pop(key, None)
