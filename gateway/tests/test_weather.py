import asyncio

import httpx
import pytest

from gateway import weather

FORECAST = {
    'current': {'time': '2026-11-16T12:15', 'temperature_2m': 14.5, 'relative_humidity_2m': 72,
                'wind_speed_10m': 4.0, 'wind_direction_10m': 91, 'visibility': 9740.0},
    'hourly': {'time': ['2026-11-16T12:00', '2026-11-16T13:00'], 'wind_speed_10m': [3.0, 15.0], 'visibility': [9400.0, 800.0],
               'temperature_2m': [14.2, -1.5]},
}
MARINE = {
    'current': {'time': '2026-11-16T12:15', 'wave_height': 0.22, 'wave_period': 2.5, 'sea_surface_temperature': 14.4},
    'hourly': {'time': ['2026-11-16T12:00', '2026-11-16T13:00'], 'wave_height': [0.2, 3.1]},
}


def test_build_env_maps_open_meteo_to_athena_shape():
    env = weather.build_env(FORECAST, MARINE)
    assert env['live'] is True
    assert env['observed'] == '2026-11-16T12:15:00+00:00'
    assert env['hs'] == 0.22 and env['period'] == 2.5 and env['sst'] == 14.4
    assert env['wind_ms'] == 4.0 and env['wind_kts'] == 7.8 and env['wind_dir'] == 91 and env['wind_cardinal'] == 'E'
    assert env['visibility_km'] == 9.7 and env['air_temp'] == 14.5 and env['humidity'] == 72
    assert env['sea_state'] == 2
    assert env['forecast'][1] == {'time': '2026-11-16T13:00:00+00:00', 'hs': 3.1, 'wind_ms': 15.0, 'visibility_km': 0.8, 'air_temp': -1.5}


def test_build_env_without_marine_data_on_land():
    env = weather.build_env(FORECAST, None)
    assert env['live'] is True and env['hs'] is None and env['sea_state'] is None and env['sst'] is None


def test_coordinates_are_coarsened_before_leaving_gateway():
    assert weather.coarse(37.456789, 126.123456) == (37.46, 126.12)


@pytest.mark.parametrize('hs,state', [(0, 0), (0.05, 1), (0.4, 2), (1.0, 3), (2.0, 4), (3.5, 5), (5, 6), (8, 7), (12, 8)])
def test_sea_state(hs, state):
    assert weather.sea_state(hs) == state

def test_external_api_is_off_by_default():
    """H8: 기본(MOBILE_ALLOW_EXTERNAL_APIS=0)에는 Open-Meteo 를 부르지 않고 위치를 밖으로 보내지 않는다."""
    class Boom:
        calls = 0

        async def get(self, *a, **k):
            Boom.calls += 1
            raise AssertionError('외부 호출이 일어나면 안 된다')

    got = asyncio.run(weather.Weather().get(Boom(), 37.5, 126.0))
    assert got['live'] is False and 'MOBILE_ALLOW_EXTERNAL_APIS' in got['error'] and Boom.calls == 0


def test_external_api_flag_allows_call():
    class Fake:
        calls = 0

        async def get(self, *a, **k):
            Fake.calls += 1
            raise httpx.ConnectError('offline')

    got = asyncio.run(weather.Weather(allow_external=True).get(Fake(), 37.5, 126.0))
    assert Fake.calls == 2 and got['live'] is False
