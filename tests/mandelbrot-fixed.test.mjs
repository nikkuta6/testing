import assert from 'node:assert/strict';
import test from 'node:test';
import { cameraCoordinates, fixedWords, gpuCameraInRange } from '../web/mandelbrot-fixed.mjs';

function integer([low, high]) {
  return BigInt.asIntN(64, BigInt(high) << 32n | BigInt(low));
}

test('both words preserve coordinate changes beyond single precision at ×10¹²', () => {
  const plane = { left: -0.743643887037151, right: -0.743643887033651,
    bottom: 0.131825904202705, top: 0.13182590420533 };
  const data = cameraCoordinates(640, 480, plane);
  for (const [start, count, direction] of [[0, 640, 1n], [640, 480, -1n]]) {
    let previous = integer(data.subarray(start * 2, start * 2 + 2));
    for (let n = start + 1; n < start + count; n++) {
      const current = integer(data.subarray(n * 2, n * 2 + 2));
      assert.ok(direction * (current - previous) > 0n);
      previous = current;
    }
  }
  assert.equal(Math.fround(plane.left), Math.fround(plane.right));
  assert.equal(Math.fround(plane.bottom), Math.fround(plane.top));
});

test('signed fixed point packs exact dyadic values and checks the safe camera range', () => {
  assert.equal(integer(fixedWords(-1.25)), -(5n << 51n));
  assert.equal(integer(fixedWords(2 ** -53)), 1n);
  assert.equal(integer(fixedWords(-(2 ** -53))), -1n);
  assert.equal(gpuCameraInRange({ left: -4, right: 4, bottom: -4, top: 4 }), true);
  assert.equal(gpuCameraInRange({ left: -4, right: 4.1, bottom: -4, top: 4 }), false);
});
