// Match the shader's f32 origin + index * step, allowing either rounded multiplication or FMA.
function axisIsDistinct(origin, step, count) {
  origin = Math.fround(origin);
  step = Math.fround(step);
  // Some adapters flush subnormal values to zero.
  if (!Number.isFinite(origin) || !Number.isFinite(step) || Math.abs(step) < 2 ** -126) return false;
  let rounded = origin, fused = origin;
  for (let index = 1; index < count; index++) {
    const offset = index * step;
    const nextRounded = Math.fround(origin + Math.fround(offset));
    const nextFused = Math.fround(origin + offset);
    if (!Number.isFinite(nextRounded) || !Number.isFinite(nextFused)
        || (nextRounded - rounded) * step <= 0 || (nextFused - fused) * step <= 0) return false;
    rounded = nextRounded;
    fused = nextFused;
  }
  return true;
}

export function gpuCoordinatesAreDistinct(plane, width, height) {
  return axisIsDistinct(plane.left, (plane.right - plane.left) / width, width)
    && axisIsDistinct(plane.top, (plane.bottom - plane.top) / height, height);
}
