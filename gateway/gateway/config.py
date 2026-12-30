"""환경변수 설정. 기본값은 같은 PC에서 ATHENA(5001)와 함께 돌리는 경우다."""
import os
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# 단말이 고르는 통신 프로파일 → 표적 변경분을 묶어 보내는 간격(초).
# 위성망은 지연이 크고 요금이 비싸므로 더 길게 묶는다.
DEFAULT_PROFILES = {'lte': 1.0, 'sat': 5.0}


@dataclass(frozen=True)
class Settings:
    athena_url: str = 'https://127.0.0.1:5001'
    athena_verify_tls: bool = False
    data_dir: Path = ROOT / 'data'
    token_ttl_s: int = 12 * 3600
    app_dist: Path = ROOT.parent / 'app' / 'dist'
    profiles: dict = field(default_factory=lambda: dict(DEFAULT_PROFILES))
    # AI 참모: Ollama 주소·모델 (ATHENA v4 와 같은 기본 모델). 빈 주소면 AI 없이 상황 요약만 준다
    ollama_url: str = 'http://127.0.0.1:11434'
    ai_model: str = 'exaone3.5:2.4b'
    ai_timeout_s: float = 90.0
    # 3D 지형: ATHENA v4 GEBCO 고도 격자 폴더 (depth_i16.bin/.json)
    dem_dir: Path = Path('D:/개발/athena_v4/map/bathymetry')
    # 3D 건물: 국가 건물 자료 타일 파일. None 이면 dem_dir/buildings.mbtiles
    buildings_file: Path | None = None
    # 이동궤적을 DB 에 남겨 두는 기간(일). 지난 점은 한 시간마다 지운다
    trail_keep_days: float = 30.0
    # APOLLO 드론 연동 (apollo 서버 HUD 주소). 빈 값이면 끈다
    apollo_ws_url: str = 'wss://127.0.0.1:8443/ws/hud'
    # 공공 CCTV: 국가교통정보센터(ITS) 오픈API 인증키. 빈 값이면 CCTV 층이 비어 있다
    its_api_key: str = ''
    # 외부 인터넷 API(Open-Meteo 기상, ITS CCTV) 호출 허용. 기본 0(폐쇄망/OPSEC 우선)
    allow_external_apis: bool = False
    # MeshCore 지휘소 브리지 (gateway/gateway/meshcore_bridge.py). 기본은 꺼져 있다 — 켜지 않으면 기존 동작 그대로.
    # secret(MESHCORE_SECRET_HEX)은 하드코딩하지 않고 data/meshcore_secret.hex(0600) 또는 환경변수로만 받는다.
    meshcore_enabled: bool = False
    meshcore_transport: str = 'serial'          # serial | ble | tcp
    meshcore_port: str = ''                     # USB 시리얼 포트 (COM3, /dev/ttyUSB0)
    meshcore_baud: int = 115200
    meshcore_ble_address: str = ''
    meshcore_ble_pin: str = ''
    meshcore_host: str = ''                     # tcp 전송 호스트
    meshcore_tcp_port: int = 5000
    meshcore_channel: int = 1                   # 0(공개 채널)은 쓰지 않는다
    meshcore_channel_name: str = 'ATAK-OP-7B'
    meshcore_data_type: int = 0xFFFF            # 개발용 (배포 전 number_allocations 등록값)
    meshcore_min_gap_s: float = 3.0             # 송신 간 최소 간격(초)
    meshcore_node_name: str = 'ATK-HQ'
    meshcore_secret_hex: str = ''               # 32자 16진수. 비우면 data/meshcore_secret.hex 를 쓴다

    @property
    def tile_cache_dir(self) -> Path:
        return self.data_dir / 'tiles'

    @property
    def athena_ws_url(self) -> str:
        if self.athena_url.startswith('https://'):
            return 'wss://' + self.athena_url[len('https://'):] + '/ws'
        return 'ws://' + self.athena_url.removeprefix('http://') + '/ws'


def _v4_root() -> Path:
    from .direct import _find_v4_root  # ATHENA v4 위치 찾기 규칙을 같이 쓴다
    return _find_v4_root()


def _read_env_file(path: Path) -> None:
    """gateway/.env 의 KEY=VALUE 줄을 환경변수로 채운다 (이미 있는 환경변수가 우선). 비밀 값을 커밋하지 않으려는 것."""
    if not path.is_file():
        return
    for line in path.read_text(encoding='utf-8').splitlines():
        key, sep, value = line.strip().partition('=')
        if sep and key and not key.startswith('#'):
            os.environ.setdefault(key.strip(), value.strip().strip('"\''))


def load() -> Settings:
    _read_env_file(ROOT / '.env')
    return Settings(
        athena_url=os.environ.get('ATHENA_URL', 'https://127.0.0.1:5001').rstrip('/'),
        # ATHENA 인증서는 자체 서명이라 기본은 검증하지 않는다. 정식 인증서를 쓰면 1 로 켠다.
        athena_verify_tls=os.environ.get('ATHENA_VERIFY_TLS', '0') == '1',
        data_dir=Path(os.environ.get('MOBILE_DATA_DIR', ROOT / 'data')),
        token_ttl_s=int(float(os.environ.get('MOBILE_TOKEN_TTL_HOURS', '12')) * 3600),
        app_dist=Path(os.environ.get('MOBILE_APP_DIST', ROOT.parent / 'app' / 'dist')),
        ollama_url=os.environ.get('OLLAMA_URL', 'http://127.0.0.1:11434').rstrip('/'),
        ai_model=os.environ.get('MOBILE_AI_MODEL') or os.environ.get('OLLAMA_MODEL') or 'exaone3.5:2.4b',
        ai_timeout_s=float(os.environ.get('MOBILE_AI_TIMEOUT_S', '90')),
        dem_dir=Path(os.environ.get('MOBILE_DEM_DIR') or (_v4_root() / 'map' / 'bathymetry')),
        buildings_file=Path(os.environ['MOBILE_BUILDINGS_FILE']) if os.environ.get('MOBILE_BUILDINGS_FILE') else None,
        trail_keep_days=float(os.environ.get('MOBILE_TRAIL_DAYS', '30')),
        apollo_ws_url=os.environ.get('APOLLO_WS_URL', 'wss://127.0.0.1:8443/ws/hud').strip(),
        its_api_key=os.environ.get('ITS_API_KEY', '').strip(),
        allow_external_apis=os.environ.get('MOBILE_ALLOW_EXTERNAL_APIS', '0').strip() == '1',
        meshcore_enabled=os.environ.get('MESHCORE_ENABLED', '0').strip().lower() in ('1', 'true', 'yes', 'on'),
        meshcore_transport=(os.environ.get('MESHCORE_TRANSPORT', 'serial').strip().lower() or 'serial'),
        meshcore_port=os.environ.get('MESHCORE_PORT', '').strip(),
        meshcore_baud=int(float(os.environ.get('MESHCORE_BAUD', '115200'))),
        meshcore_ble_address=os.environ.get('MESHCORE_BLE_ADDRESS', '').strip(),
        meshcore_ble_pin=os.environ.get('MESHCORE_BLE_PIN', '').strip(),
        meshcore_host=os.environ.get('MESHCORE_HOST', '').strip(),
        meshcore_tcp_port=int(float(os.environ.get('MESHCORE_TCP_PORT', '5000'))),
        meshcore_channel=int(float(os.environ.get('MESHCORE_CHANNEL', '1'))),
        meshcore_channel_name=os.environ.get('MESHCORE_CHANNEL_NAME', 'ATAK-OP-7B').strip() or 'ATAK-OP-7B',
        meshcore_data_type=int(os.environ.get('MESHCORE_DATA_TYPE') or '0xFFFF', 0),
        meshcore_min_gap_s=float(os.environ.get('MESHCORE_MIN_GAP_S', '3')),
        meshcore_node_name=os.environ.get('MESHCORE_NODE_NAME', 'ATK-HQ').strip() or 'ATK-HQ',
        meshcore_secret_hex=os.environ.get('MESHCORE_SECRET_HEX', '').strip(),
    )
