import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GeoIndex, haversineKm, stepToward } from '../src/geo.js';

test('haversine: Siam to Asok is roughly 3 km', () => {
  const d = haversineKm({ lat: 13.7466, lng: 100.5347 }, { lat: 13.7370, lng: 100.5600 });
  assert.ok(d > 2.5 && d < 3.2, `got ${d}`);
});

test('GeoIndex.nearby returns only points inside the radius, nearest first', () => {
  const g = new GeoIndex();
  g.upsert('near', 13.7470, 100.5350);
  g.upsert('mid', 13.7560, 100.5347); // ~1 km north
  g.upsert('far', 13.8500, 100.5347); // ~11 km north
  const ids = g.nearby(13.7466, 100.5347, 2).map((x) => x.id);
  assert.deepEqual(ids, ['near', 'mid']);
});

test('GeoIndex moves a point between cells and removes it', () => {
  const g = new GeoIndex();
  g.upsert('a', 13.70, 100.50);
  g.upsert('a', 13.80, 100.60);
  assert.equal(g.nearby(13.70, 100.50, 1).length, 0);
  assert.equal(g.nearby(13.80, 100.60, 1).length, 1);
  g.remove('a');
  assert.equal(g.nearby(13.80, 100.60, 1).length, 0);
  assert.equal(g.cells.size, 0);
});

test('stepToward never overshoots', () => {
  const to = { lat: 13.75, lng: 100.54 };
  assert.deepEqual(stepToward({ lat: 13.7499, lng: 100.54 }, to, 5), to);
});
