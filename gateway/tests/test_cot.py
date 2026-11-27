import xml.etree.ElementTree as ET
from datetime import datetime

from gateway.cot import delete_event, object_event, position_event

NOW = 1_800_000_000.0


def _ts(s: str) -> float:
    return datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()


def _pos(**kw):
    return {'user_id': 'u1', 'callsign': '알파1', 'display_name': '홍길동', 'lat': 37.5, 'lon': 127.0,
            'accuracy': 8, 'heading': 90, 'speed': 2.0, 'symbol': None, 't': int(NOW * 1000), **kw}


def _obj(kind='contact', **data):
    geom = data.pop('geom', {'type': 'Point', 'coordinates': [127.1, 37.6]})
    return {'id': 'c1', 'kind': kind, 'scope': 'all', 'updated_at': '2026-11-28T00:00:00+00:00', 'data': {'geom': geom, **data}}


def test_position_event():
    ev = ET.fromstring(position_event(_pos(), 'n1', NOW))
    assert ev.get('type') == 'a-f-G-U-C' and ev.get('uid') == 'athena-n1-pos-u1' and ev.get('how') == 'm-g'
    pt = ev.find('point')
    assert pt.get('lat') == '37.5' and pt.get('lon') == '127.0' and pt.get('ce') == '8' and pt.get('hae') == '9999999'
    d = ev.find('detail')
    assert d.find('contact').get('callsign') == '알파1'
    assert d.find('__group').get('role') == 'Team Member'
    assert d.find('track').get('speed') == '2.0' and d.find('track').get('course') == '90'
    assert round(_ts(ev.get('stale')) - _ts(ev.get('time'))) == 120


def test_object_event_contact_and_marker():
    ev = ET.fromstring(object_event(_obj(affiliation='enemy', symbol='ship', label='적 고속정'), 'n1', NOW))
    assert ev.get('type') == 'a-h-S' and ev.get('how') == 'h-g-i-g-o' and ev.get('uid') == 'athena-n1-c1'
    assert ev.find('detail/contact').get('callsign') == '적 고속정'
    assert round(_ts(ev.get('stale')) - _ts(ev.get('time'))) == 600
    mk = ET.fromstring(object_event(_obj('marker', icon='op'), 'n1', NOW))
    assert mk.get('type') == 'a-u-G' and mk.find('detail/contact').get('callsign') == '관측소'
    line = _obj('marker', geom={'type': 'LineString', 'coordinates': [[127, 37], [127.1, 37.1]]})
    assert object_event(line, 'n1', NOW) is None


def test_affiliation_and_dimension_map():
    def t(**data):
        return ET.fromstring(object_event(_obj(**data), 'n1', NOW)).get('type')
    assert t(affiliation='friendly').startswith('a-f-')
    assert t(affiliation='neutral').startswith('a-n-')
    assert t(affiliation='unidentified').startswith('a-u-') and t().startswith('a-u-')
    assert t(affiliation='danger').startswith('a-h-')
    assert t(affiliation='enemy', symbol='aircraft') == 'a-h-A'
    assert t(affiliation='enemy', symbol='submarine') == 'a-h-U'
    assert t(affiliation='enemy', symbol='space') == 'a-h-P'
    assert t(affiliation='enemy', symbol='inf') == 'a-h-G-U-C'
    assert t(affiliation='enemy') == 'a-h-G'


def test_delete_event():
    ev = ET.fromstring(delete_event('athena-n1-c1', NOW))
    assert ev.get('type') == 't-x-d-d'
    link = ev.find('detail/link')
    assert link.get('uid') == 'athena-n1-c1' and link.get('relation') == 'none'


def test_text_is_escaped():
    ev = ET.fromstring(object_event(_obj(label='<b>&"'), 'n1', NOW))
    assert ev.find('detail/contact').get('callsign') == '<b>&"'


def test_target_event():
    from gateway.cot import target_event
    ev = ET.fromstring(target_event({'id': 't1', 'name': '적 함정', 'type': 'ship', 'status': 'enemy',
                                     'latitude': 37.0, 'longitude': 125.0, 'speed': 19.4384, 'heading': 270}, 'n1', NOW))
    assert ev.get('uid') == 'athena-n1-t-t1' and ev.get('type') == 'a-h-S'
    assert ev.find('detail/track').get('speed') == '10.0' and ev.find('detail/track').get('course') == '270'
    assert target_event({'id': 'x'}, 'n1', NOW) is None


# ── 받기 (ATAK → 아테나) ──
def _xml(cot_type='a-f-G-U-C', uid='ANDROID-abc', lat=37.5, lon=127.0, stale=90, detail='', iso=None):
    from gateway.cot import _iso
    st = iso if iso is not None else _iso(NOW + stale)
    return (f'<?xml version="1.0" encoding="UTF-8"?><event version="2.0" uid="{uid}" type="{cot_type}" how="m-g" '
            f'time="{_iso(NOW)}" start="{_iso(NOW)}" stale="{st}"><point lat="{lat}" lon="{lon}" hae="10" ce="5" le="9999999"/>'
            f'<detail>{detail}</detail></event>').encode()


def test_parse_atak_sa():
    from gateway.cot import parse_event
    r = parse_event(_xml(detail='<contact callsign="BRAVO"/><track course="45" speed="5"/><takv platform="ATAK-CIV"/>'), NOW)
    t = r['target']
    assert r['op'] == 'upsert' and t['id'] == 'atak-ANDROID-abc' and t['name'] == 'BRAVO'
    assert t['status'] == 'friendly' and t['type'] == 'land' and t['source_type'] == 'atak'
    assert t['heading'] == 45 and t['speed'] == 9.7 and t['latitude'] == 37.5
    assert abs(r['ttl'] - 90) <= 1


def test_parse_hostile_and_spot():
    from gateway.cot import parse_event
    t = parse_event(_xml('a-h-A-M-F', detail='<contact callsign="적기"/>'), NOW)['target']
    assert t['status'] == 'enemy' and t['type'] == 'aircraft'
    t = parse_event(_xml('a-n-S'), NOW)['target']
    assert t['status'] == 'neutral' and t['type'] == 'ship'
    t = parse_event(_xml('a-u-G'), NOW)['target']
    assert t['status'] == 'unidentified' and t['type'] == 'land' and t['name'] == 'DROID-abc'[-8:]
    t = parse_event(_xml('b-m-p-s-m', uid='spot-12345678'), NOW)['target']
    assert t['status'] == 'unidentified' and t['type'] == 'land' and t['name'] == '12345678'


def test_parse_delete():
    from gateway.cot import parse_event
    r = parse_event(_xml('t-x-d-d', uid='del-1', detail='<link uid="ANDROID-abc" relation="none"/>'), NOW)
    assert r == {'op': 'delete', 'id': 'atak-ANDROID-abc'}


def test_parse_rejects():
    from gateway.cot import MAX_EVENT_BYTES, parse_event
    bomb = b'<?xml version="1.0"?><!DOCTYPE e [<!ENTITY a "aaaa">]><event uid="x" type="a-h-G"><point lat="1" lon="1"/></event>'
    assert parse_event(bomb, NOW) is None
    assert parse_event(b'<!entity x>' + _xml(), NOW) is None
    assert parse_event(_xml(detail='<remarks>' + 'a' * MAX_EVENT_BYTES + '</remarks>'), NOW) is None
    assert parse_event(b'<event uid="x"', NOW) is None
    assert parse_event(b'<other uid="x" type="a-h-G"><point lat="1" lon="1"/></other>', NOW) is None
    assert parse_event(_xml('t-x-c-t'), NOW) is None
    assert parse_event(_xml('b-t-f'), NOW) is None
    assert parse_event(_xml(lat=95), NOW) is None
    assert parse_event(_xml(lat='abc'), NOW) is None
    assert parse_event(_xml(uid='athena-n9-c1'), NOW) is None
    assert parse_event(b'\xff\xfe', NOW) is None


def test_parse_ttl_clamped():
    from gateway.cot import parse_event
    assert parse_event(_xml(stale=-50), NOW)['ttl'] == 30
    assert parse_event(_xml(stale=86400), NOW)['ttl'] == 3600
    assert parse_event(_xml(iso='bad'), NOW)['ttl'] == 30
