import { loadMandelbrotRuntime, decodeBand } from './wasm-loader.mjs';

const ready = loadMandelbrotRuntime();
self.onmessage = async ({ data: { renderId, width, height, plane, limit, fromPixel, toPixel } }) => {
  try {
    const { exports: wasm } = await ready;
    const batch = JSON.parse(wasm.renderPixelBatch(plane.left, plane.right, plane.bottom, plane.top,
      width, height, fromPixel, toPixel, limit));
    const pixels = decodeBand(batch.pixels);
    self.postMessage({ renderId, fromPixel, toPixel, instructions: batch.instructions, pixels: pixels.buffer }, [pixels.buffer]);
  } catch (error) {
    self.postMessage({ renderId, error: error.message || String(error) });
  }
};
