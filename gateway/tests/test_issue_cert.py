"""게이트웨이 전용 CA 와 서버 인증서 발급 스크립트(tools/issue_cert.sh) 시험."""
import stat
import subprocess
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / 'tools' / 'issue_cert.sh'


def issue(cert_dir: Path, *ips: str) -> subprocess.CompletedProcess:
    return subprocess.run(['sh', str(SCRIPT), str(cert_dir), *ips], capture_output=True, text=True)


def san(cert: Path) -> str:
    return subprocess.run(['openssl', 'x509', '-in', str(cert), '-noout', '-ext', 'subjectAltName'],
                          capture_output=True, text=True, check=True).stdout


def test_issues_ca_and_server_cert(tmp_path):
    r = issue(tmp_path, '192.0.2.10', '10.0.0.5', 'fe80::1')
    assert r.returncode == 0, r.stderr
    for name in ('ca.pem', 'ca-key.pem', 'cert.pem', 'key.pem'):
        assert (tmp_path / name).is_file()
    v = subprocess.run(['openssl', 'verify', '-CAfile', str(tmp_path / 'ca.pem'), str(tmp_path / 'cert.pem')],
                       capture_output=True, text=True)
    assert 'OK' in v.stdout


def test_san_has_ipv4_only(tmp_path):
    assert issue(tmp_path, '192.0.2.10', '10.0.0.5', 'fe80::1').returncode == 0
    s = san(tmp_path / 'cert.pem')
    for want in ('127.0.0.1', '192.0.2.10', '10.0.0.5', 'localhost'):
        assert want in s
    assert 'fe80' not in s.lower()


def test_keeps_ca_reissues_server(tmp_path):
    assert issue(tmp_path, '192.0.2.10').returncode == 0
    ca, cert = (tmp_path / 'ca.pem').read_bytes(), (tmp_path / 'cert.pem').read_bytes()
    assert issue(tmp_path, '192.0.2.20').returncode == 0
    assert (tmp_path / 'ca.pem').read_bytes() == ca
    assert (tmp_path / 'cert.pem').read_bytes() != cert
    s = san(tmp_path / 'cert.pem')
    assert '192.0.2.20' in s and '192.0.2.10' not in s


def test_key_permissions(tmp_path):
    assert issue(tmp_path, '192.0.2.10').returncode == 0
    for name in ('ca-key.pem', 'key.pem'):
        assert stat.S_IMODE((tmp_path / name).stat().st_mode) == 0o600


def test_keeps_server_cert_when_ips_unchanged(tmp_path):
    """IP 가 그대로면 인증서를 바꾸지 않는다 (브라우저가 '무시하고 진행'한 인증서가 재시작마다 바뀌면 통신 두절)"""
    assert issue(tmp_path, '192.0.2.10', '10.0.0.5').returncode == 0
    cert, key = (tmp_path / 'cert.pem').read_bytes(), (tmp_path / 'key.pem').read_bytes()
    assert issue(tmp_path, '10.0.0.5', '192.0.2.10').returncode == 0
    assert (tmp_path / 'cert.pem').read_bytes() == cert
    assert (tmp_path / 'key.pem').read_bytes() == key


def test_reissues_when_ip_added(tmp_path):
    assert issue(tmp_path, '192.0.2.10').returncode == 0
    cert = (tmp_path / 'cert.pem').read_bytes()
    assert issue(tmp_path, '192.0.2.10', '192.0.2.30').returncode == 0
    assert (tmp_path / 'cert.pem').read_bytes() != cert
    assert '192.0.2.30' in san(tmp_path / 'cert.pem')


def test_reissues_cert_not_from_ca(tmp_path):
    """예전 자체 서명 인증서가 남아 있으면 CA 발급본으로 바꾼다 (앱이 접속하지 못하므로)"""
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=old',
                    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:192.0.2.10',
                    '-keyout', str(tmp_path / 'key.pem'), '-out', str(tmp_path / 'cert.pem')],
                   capture_output=True, check=True)
    assert issue(tmp_path, '192.0.2.10').returncode == 0
    v = subprocess.run(['openssl', 'verify', '-CAfile', str(tmp_path / 'ca.pem'), str(tmp_path / 'cert.pem')],
                       capture_output=True, text=True)
    assert 'OK' in v.stdout
