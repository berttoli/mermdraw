import test from 'node:test';
import assert from 'node:assert/strict';
import { exportSize } from '../web/export.js';

test('small diagrams export at 2× for crisp text', () => {
  assert.deepEqual(exportSize(600, 320), [1200, 640]);
});

test('large exports preserve the aspect ratio and cap the longest edge', () => {
  assert.deepEqual(exportSize(5000, 2500), [2048, 1024]);
  assert.deepEqual(exportSize(2500, 5000), [1024, 2048]);
});

test('extreme aspect ratios still produce a usable bitmap', () => {
  assert.deepEqual(exportSize(1, 1e9), [1, 2048]);
});

test('empty and invalid sizes are rejected before allocating a bitmap', () => {
  for (const bad of [0, -1, NaN, Infinity]) {
    assert.throws(() => exportSize(10, bad), /Nothing to export/);
  }
});
