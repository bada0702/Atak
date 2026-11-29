import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLD_BOUNDS, BLD_ZOOM, bldUrlTemplate, buildingVisibility } from '../src/map/buildings.ts';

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
