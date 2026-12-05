import { imaginaryAtRow } from './mandelbrot-symmetry.mjs';

// Two u32 words store signed fixed point with 53 fractional bits. On [-4, 4],
// even the cardioid test intermediates in mandelbrot.lang fit in [-1024, 1024).
const fractionalBits = 53;
const scale = 2 ** fractionalBits;

export function fixedWords(value) {
  if (!Number.isFinite(value) || value < -1024 || value >= 1024) {
    throw new RangeError('Значение вне диапазона арифметики шейдера Мандельброта');
  }
  const encoded = BigInt.asUintN(64, BigInt(Math.round(value * scale)));
  return [Number(encoded & 0xffffffffn), Number(encoded >> 32n)];
}

export function cameraCoordinates(width, height, plane, rows = height) {
  const { left, right } = plane;
  const words = new Uint32Array(2 * (width + rows));
  // Match the f64 evaluation order in mandelbrot.lang before sending both words to the GPU.
  for (let x = 0; x < width; x++) words.set(fixedWords(left + x / width * (right - left)), 2 * x);
  for (let y = 0; y < rows; y++) words.set(fixedWords(imaginaryAtRow(y, height, plane)), 2 * (width + y));
  return words;
}

export function gpuCameraInRange({ left, right, bottom, top }) {
  return left >= -4 && right <= 4 && bottom >= -4 && top <= 4 && left < right && bottom < top;
}

export const fixedShader = /* wgsl */ `
alias Wide = vec2<u32>;

fn wide_add(a: Wide, b: Wide) -> Wide {
  let low = a.x + b.x;
  return Wide(low, a.y + b.y + u32(low < a.x));
}

fn wide_neg(a: Wide) -> Wide { return wide_add(~a, Wide(1u, 0u)); }
fn wide_sub(a: Wide, b: Wide) -> Wide { return wide_add(a, wide_neg(b)); }
fn wide_lt(a: Wide, b: Wide) -> bool {
  let highA = bitcast<i32>(a.y);
  let highB = bitcast<i32>(b.y);
  return highA < highB || (highA == highB && a.x < b.x);
}

fn mul_word(a: u32, b: u32) -> Wide {
  let loA = a & 65535u;
  let loB = b & 65535u;
  let hiA = a >> 16u;
  let hiB = b >> 16u;
  let lo = loA * loB;
  let first = hiA * loB + (lo >> 16u);
  let second = loA * hiB + (first & 65535u);
  return Wide((second << 16u) | (lo & 65535u), hiA * hiB + (first >> 16u) + (second >> 16u));
}

fn wide_mul(a: Wide, b: Wide) -> Wide {
  let negativeA = bitcast<i32>(a.y) < 0;
  let negativeB = bitcast<i32>(b.y) < 0;
  let x = select(a, wide_neg(a), negativeA);
  let y = select(b, wide_neg(b), negativeB);
  let ll = mul_word(x.x, y.x);
  let lh = mul_word(x.x, y.y);
  let hl = mul_word(x.y, y.x);
  let hh = mul_word(x.y, y.y);

  let cross1 = ll.y + lh.x;
  let word1 = cross1 + hl.x;
  let carry1 = u32(cross1 < ll.y) + u32(word1 < cross1);
  let cross2 = lh.y + hl.y;
  let upper = cross2 + hh.x;
  let word2 = upper + carry1;
  let word3 = hh.y + u32(cross2 < lh.y) + u32(upper < cross2) + u32(word2 < upper);

  // Shift the 128-bit product back by 53, rounding to the nearest fixed point.
  let scaled = Wide((word1 >> 21u) | (word2 << 11u), (word2 >> 21u) | (word3 << 11u));
  let rounded = wide_add(scaled, Wide((word1 >> 20u) & 1u, 0u));
  return select(rounded, wide_neg(rounded), negativeA != negativeB);
}

fn wide_from_int(value: i32) -> Wide { return Wide(0u, bitcast<u32>(value) << 21u); }

fn wide_to_float(value: Wide) -> f32 {
  let negative = bitcast<i32>(value.y) < 0;
  let magnitude = select(value, wide_neg(value), negative);
  let result = f32(magnitude.y) * 0x1p-21f + f32(magnitude.x) * 0x1p-53f;
  return select(result, -result, negative);
}
`;
