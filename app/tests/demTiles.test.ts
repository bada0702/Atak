import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEM_MAX_ZOOM, demNeedsRefresh, demTileUrl, demUrlTemplate } from '../src/map/demTiles.ts';

test('dem urls carry the data version so old GEBCO tiles on the device are not reused', () => {
  assert.equal(demTileUrl('https://h', 12, 3, 4), 'https://h/tiles/dem/12/3/4?v=3');
  assert.equal(demUrlTemplate('https://h'), 'https://h/tiles/dem/{z}/{x}/{y}?v=3');
  assert.equal(DEM_MAX_ZOOM, 12);
});

test('areas saved before the 30m data need the terrain re-downloaded', () => {
  assert.equal(demNeedsRefresh({ layers: ['vector', 'dem'] }), true);
  assert.equal(demNeedsRefresh({ layers: ['vector', 'dem'], demV: 2 }), true);
  assert.equal(demNeedsRefresh({ layers: ['vector', 'dem'], demV: 3 }), false);
  assert.equal(demNeedsRefresh({ layers: ['vector'] }), false);
});
