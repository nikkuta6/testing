import assert from 'node:assert/strict';
import test from 'node:test';
import { gpuCoordinatesAreDistinct } from '../web/mandelbrot-precision.mjs';

test('overview and moderate zoom keep neighbouring samples distinct on both axes', () => {
  const overview = { left: -2.5, right: 1, bottom: -1.3125, top: 1.3125 };
  const zoom = { left: -0.75, right: -0.7497, bottom: 0.09, top: 0.090225 };
  assert.equal(gpuCoordinatesAreDistinct(overview, 640, 480), true);
  assert.equal(gpuCoordinatesAreDistinct(zoom, 640, 480), true);
});

test('the precision limit depends on raster size and the offset from zero', () => {
  const plane = { left: -0.75, right: -0.75 + 1e-6, bottom: 0, top: 1e-6 };
  assert.equal(gpuCoordinatesAreDistinct(plane, 640, 480), false);
  assert.equal(gpuCoordinatesAreDistinct(plane, 8, 8), true);
  assert.equal(gpuCoordinatesAreDistinct({ ...plane, left: 0, right: 1e-6 }, 640, 480), true);
  assert.equal(gpuCoordinatesAreDistinct({ ...plane, left: 0, right: 1e-6,
    bottom: 0.5, top: 0.5 + 1e-6 }, 640, 480), false);
});
