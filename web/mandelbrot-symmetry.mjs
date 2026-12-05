// This grid includes the top edge but excludes the bottom edge. Where the
// viewport is centred, rows y and height - y are conjugates, except for row 0.
export function mandelbrotRowCount(height, { top, bottom }) {
  return top === -bottom ? Math.floor(height / 2) + 1 : height;
}

export function imaginaryAtRow(row, height, { top, bottom }) {
  return top === -bottom ? (height - 2 * row) / height * top : top - row / height * (top - bottom);
}

// Mirror an available band in the same raster and return the mirrored interval.
export function mirrorMandelbrotBand(pixels, width, height, fromRow, toRow) {
  const first = Math.max(Math.floor(height / 2) + 1, height - toRow + 1);
  const last = Math.min(height, height - fromRow + 1);
  if (first >= last) return null;
  const stride = width * 4;
  for (let row = first; row < last; row++) {
    const offset = (height - row) * stride;
    pixels.copyWithin(row * stride, offset, offset + stride);
  }
  return [first, last];
}
