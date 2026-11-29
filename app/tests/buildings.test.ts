import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLD_BOUNDS, BLD_ZOOM, bldRanges, bldUrlTemplate, buildingVisibility } from '../src/map/buildings.ts';

test('3D off hides both building layers', () => {
  assert.deepEqual(buildingVisibility(false, true), { 'building-3d': 'none', 'building-kr-3d': 'none' });
  assert.deepEqual(buildingVisibility(false, false), { 'building-3d': 'none', 'building-kr-3d': 'none' });
});

test('national buildings replace OSM buildings in 3D so the same building is not drawn twice', () => {
  assert.deepEqual(buildingVisibility(true, true), { 'building-3d': 'none', 'building-kr-3d': 'visible' });
});

test('without national data the OSM buildings stay as before', () => {
  assert.deepEqual(buildingVisibility(true, false), { 'building-3d': 'visible', 'building-kr-3d': 'none' });
});

test('building tile url and range match the gateway', () => {
  assert.equal(bldUrlTemplate('https://a'), 'https://a/tiles/bld/{z}/{x}/{y}');
  assert.equal(BLD_ZOOM, 14);
  assert.deepEqual(BLD_BOUNDS, [124, 33, 132, 39]);
});

test('offline download counts no building tiles below zoom 14', () => {
  assert.deepEqual(bldRanges([127, 37.4, 127.1, 37.5], 13), []);
});

test('offline download takes building tiles at zoom 14 only, inside the data range', () => {
  const r = bldRanges([127, 37.4, 127.1, 37.5], 16);
  assert.equal(r.length, 1);
  assert.equal(r[0].z, 14);
  assert.ok(r[0].x0 <= 13971 && 13971 <= r[0].x1);
  assert.deepEqual(bldRanges([140, 37, 141, 38], 16), []);
});
