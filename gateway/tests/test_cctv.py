import asyncio

import httpx

from gateway import cctv

from test_app import auth_header, env  # noqa: F401  (픽스처 재사용)


def its_item(name, x, y, url='https://cctv.example/1/abc'):
    return {'roadsectionid': '', 'coordx': x, 'coordy': y, 'cctvresolution': '', 'filecreatetime': '', 'cctvtype': 4,
            'cctvformat': 'HLS', 'cctvname': name, 'cctvurl': url}


def payload(*items):
    return {'response': {'coordtype': 1, 'data': list(items)}}


def test_parse_maps_its_fields():
    cams = cctv.parse(payload(its_item('[수도권제1순환선] 판교분기점', 127.097, 37.4067)), 'ex')
    assert cams == [{'id': cams[0]['id'], 'name': '[수도권제1순환선] 판교분기점', 'lat': 37.4067, 'lon': 127.097,
                     'url': 'https://cctv.example/1/abc', 'road': 'ex'}]
    # 목록 순서가 바뀌어도 같은 카메라는 같은 id
    again = cctv.parse(payload(its_item('다른 곳', 127.0, 37.0), its_item('[수도권제1순환선] 판교분기점', 127.097, 37.4067)), 'ex')
    assert again[1]['id'] == cams[0]['id']


def test_parse_drops_missing_coords():
    cams = cctv.parse(payload(its_item('a', 0, 0), its_item('b', None, 37.0), its_item('c', 127.0, 37.0, url='')), 'its')
    assert cams == []
    assert cctv.parse({}, 'ex') == [] and cctv.parse({'response': {'data': None}}, 'ex') == []


class FakeHttp:
    def __init__(self, data_by_road, fail=False):
        self.data, self.fail, self.calls = data_by_road, fail, 0

    async def get(self, url, params=None, timeout=None):
        self.calls += 1
        if self.fail:
            raise httpx.ConnectError('down')
        return httpx.Response(200, json=payload(*self.data[params['type']]), request=httpx.Request('GET', url))


def run(coro):
    return asyncio.run(coro)


def test_get_filters_bbox_and_caps():
    many = [its_item(f'n{i}', 127.0 + i * 1e-4, 37.5) for i in range(cctv.MAX_RESULTS + 50)]
    http = FakeHttp({'ex': many, 'its': [its_item('far', 129.0, 35.0)]})
    c = cctv.Cctv('key', allow_external=True)
    got = run(c.get(http, (126.9, 37.4, 127.2, 37.6)))
    assert got['live'] is True and len(got['cameras']) == cctv.MAX_RESULTS
    assert all(cam['road'] == 'ex' for cam in got['cameras'])
    run(c.get(http, (128.9, 34.9, 129.1, 35.1)))
    assert http.calls == 2  # ex·its 한 번씩만, 두 번째 요청은 캐시


def test_no_key_returns_not_live():
    got = run(cctv.Cctv('', allow_external=True).get(FakeHttp({}), (126, 37, 127, 38)))
    assert got['live'] is False and got['cameras'] == [] and got['error']


def test_failure_keeps_previous_list(monkeypatch):
    c = cctv.Cctv('key', allow_external=True)
    ok = FakeHttp({'ex': [its_item('a', 127.0, 37.5)], 'its': []})
    assert len(run(c.get(ok, (126, 37, 128, 38)))['cameras']) == 1
    monkeypatch.setattr(cctv, 'CACHE_TTL_S', -1)
    got = run(c.get(FakeHttp({}, fail=True), (126, 37, 128, 38)))
    assert len(got['cameras']) == 1
    fresh = run(cctv.Cctv('key', allow_external=True).get(FakeHttp({}, fail=True), (126, 37, 128, 38)))
    assert fresh['live'] is False and fresh['cameras'] == []


def test_api_requires_auth_and_bad_bbox(env):  # noqa: F811
    assert env.get('/api/cctv?bbox=126,37,127,38').status_code == 401
    h = auth_header(env)
    assert env.get('/api/cctv?bbox=abc', headers=h).status_code == 400
    assert env.get('/api/cctv?bbox=127,37,126,38', headers=h).status_code == 400
    res = env.get('/api/cctv?bbox=126,37,127,38', headers=h)  # 테스트 설정에는 키가 없다
    assert res.status_code == 200 and res.json()['live'] is False

def test_external_api_is_off_by_default():
    """H8: MOBILE_ALLOW_EXTERNAL_APIS 가 꺼져 있으면 외부 ITS API 를 부르지 않는다."""
    class Boom:
        calls = 0

        async def get(self, *a, **k):
            Boom.calls += 1
            raise AssertionError('외부 호출이 일어나면 안 된다')

    got = run(cctv.Cctv('key').get(Boom(), (126, 37, 127, 38)))
    assert got['live'] is False and got['cameras'] == []
    assert 'MOBILE_ALLOW_EXTERNAL_APIS' in got['error'] and Boom.calls == 0
