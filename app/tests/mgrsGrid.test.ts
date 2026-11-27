import { test } from 'node:test';
import assert from 'node:assert/strict';
import mgrs from 'mgrs';
const { forward } = mgrs as unknown as { forward(ll: [number, number], p?: number): string };
import { latLonToUtm, mgrsGrid, utmToLatLon, utmZone } from '../src/map/mgrsGrid.ts';

type Line = { type: 'LineString'; coordinates: number[][] };

test('zone', () => { assert.equal(utmZone(125.9), 51); assert.equal(utmZone(127.0), 52); });

test('utm roundtrip matches mgrs lib', () => {
  const u = latLonToUtm(127.0276, 37.4979);
  assert.equal(u.zone, 52);
  const m = forward([127.0276, 37.4979], 5);
  assert.equal(Math.floor(u.easting) % 100000, Number(m.slice(5, 10)));
  assert.equal(Math.floor(u.northing) % 100000, Number(m.slice(10, 15)));
  const [lon, lat] = utmToLatLon(52, u.easting, u.northing);
  assert.ok(Math.abs(lon - 127.0276) < 1e-6 && Math.abs(lat - 37.4979) < 1e-6);
});

test('1km lines sit on round MGRS values', () => {
  const fc = mgrsGrid([127.00, 37.48, 127.05, 37.52], 13);
  const lines = fc.features.filter(f => f.properties!.kind === 'line');
  assert.ok(lines.length >= 8);
  for (const line of lines) {
    const cs = (line.geometry as Line).coordinates;
    const [lon, lat] = cs[Math.floor(cs.length / 2)];
    const m = forward([lon, lat], 5);
    const e = Number(m.slice(5, 10)), n = Number(m.slice(10, 15));
    const near = (v: number) => v % 1000 < 2 || v % 1000 > 998;
    assert.ok(near(e) || near(n), m);
  }
});

test('10km grid at mid zoom marks every line major', () => {
  const fc = mgrsGrid([126.6, 37.2, 127.4, 37.8], 10);
  const lines = fc.features.filter(f => f.properties!.kind === 'line');
  assert.ok(lines.length > 0 && lines.every(f => f.properties!.major === true));
});

test('labels are two-digit km values', () => {
  const fc = mgrsGrid([127.00, 37.48, 127.05, 37.52], 13);
  const labels = fc.features.filter(f => f.properties!.kind === 'label');
  assert.ok(labels.length > 0 && labels.every(f => /^\d\d$/.test(f.properties!.text)));
});

test('zone boundary splits lines', () => {
  const fc = mgrsGrid([125.95, 37.45, 126.05, 37.50], 13);
  const lines = fc.features.filter(f => f.properties!.kind === 'line');
  assert.ok(lines.some(f => (f.geometry as Line).coordinates[0][0] < 126));
  assert.ok(lines.some(f => (f.geometry as Line).coordinates[0][0] >= 126));
  for (const f of lines) {
    const xs = (f.geometry as Line).coordinates.map(c => c[0]);
    assert.ok(Math.max(...xs) <= 126 + 1e-9 || Math.min(...xs) >= 126 - 1e-9);
  }
});

test('low zoom returns empty', () => { assert.equal(mgrsGrid([120, 30, 135, 45], 7).features.length, 0); });

test('huge area at grid zoom returns empty instead of hanging', () => {
  assert.equal(mgrsGrid([110, 20, 150, 50], 12).features.length, 0);
});
