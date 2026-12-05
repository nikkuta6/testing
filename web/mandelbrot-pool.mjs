import { mandelbrotRowCount, mirrorMandelbrotBand } from './mandelbrot-symmetry.mjs';

const MAX_MANDELBROT_THREADS = 10;

const newWorker = () => new Worker(new URL('./mandelbrot-worker.mjs', import.meta.url), { type: 'module' });
let renderSequence = 0;

/** Only idle workers are reused. Cancelling still terminates any in-flight Wasm call immediately. */
export class MandelbrotWorkers {
  constructor(createWorker = newWorker) {
    this.createWorker = createWorker;
    this.idle = [];
  }

  trim(count) {
    while (this.idle.length > count) this.idle.pop().terminate();
  }

  take() {
    return this.idle.pop() ?? this.createWorker();
  }

  release(worker) {
    worker.onmessage = null;
    worker.onerror = () => {
      this.idle = this.idle.filter(item => item !== worker);
      worker.terminate();
    };
    this.idle.push(worker);
  }

  clear() {
    this.trim(0);
  }
}

/** Pixels are queued left to right, then top to bottom. Free workers claim the next batch. */
export function startMandelbrotRender({ width, height, threads, plane, limit,
  onProgress = () => {}, onBand = () => {}, onComplete = () => {}, onError = () => {},
  now = () => performance.now(),
  createWorker = newWorker, workerPool }) {
  if (!Number.isInteger(width) || width < 1 || width > 4096) throw new RangeError('Некорректная ширина');
  if (!Number.isInteger(height) || height < 1 || height > 4096) throw new RangeError('Некорректная высота');
  if (!Number.isInteger(threads) || threads < 1 || threads > MAX_MANDELBROT_THREADS) {
    throw new RangeError(`Число потоков: 1–${MAX_MANDELBROT_THREADS}`);
  }
  const sampledRows = mandelbrotRowCount(height, plane);
  const total = width * sampledRows;
  const count = Math.min(total, threads);
  const batchLimit = limit > 1000 ? 64 : count === 1 ? 1024 : 256;
  const frame = { renderId: ++renderSequence, width, height, plane: { ...plane }, limit };
  const pixels = new Uint8ClampedArray(width * height * 4);
  const remainingByRow = new Int32Array(sampledRows).fill(width);
  workerPool?.trim(count);
  const busy = new Set();
  const startedAt = now();
  const timings = [];
  function metrics() {
    const completed = timings.filter(timing => timing.finished);
    return {
      elapsedMs: now() - startedAt,
      threads: count,
      completed: completed.length,
      workers: timings.map(timing => ({ ...timing })),
      fastest: completed.reduce((best, timing) => !best || timing.durationMs < best.durationMs ? timing : best, null),
      slowest: completed.reduce((best, timing) => !best || timing.durationMs > best.durationMs ? timing : best, null)
    };
  }
  let active = true, cursor = 0, painted = 0, remaining = count;
  function cancel() {
    active = false;
    for (const worker of busy) worker.terminate();
    busy.clear();
  }
  function fail(error) {
    if (!active) return;
    cancel();
    onError(error instanceof Error ? error : new Error(String(error)));
  }
  function postBatch(worker) {
    const fromPixel = cursor;
    // Shrink batches near the end so the last handful of expensive pixels cannot hold up one large chunk.
    const length = Math.min(batchLimit, Math.ceil((total - cursor) / (2 * count)));
    cursor += length;
    try {
      worker.postMessage({ ...frame, fromPixel, toPixel: cursor });
    } catch (error) {
      fail(error);
    }
    return { fromPixel, toPixel: cursor };
  }

  function acceptPixels(batch, buffer) {
    const { fromPixel, toPixel } = batch;
    pixels.set(new Uint8ClampedArray(buffer), fromPixel * 4);
    let first = sampledRows, last = -1;
    for (let row = Math.floor(fromPixel / width); row * width < toPixel; row++) {
      remainingByRow[row] -= Math.min(toPixel, (row + 1) * width) - Math.max(fromPixel, row * width);
      if (remainingByRow[row] === 0) {
        first = Math.min(row, first);
        last = row;
      }
    }
    // A contiguous batch can complete only a contiguous span of rows.
    // Keep the previous preview visible until a row is complete.
    if (last < first) return;
    painted += last + 1 - first;
    onBand(pixels, first, last + 1);
    if (!active || sampledRows === height) return;
    const mirrored = mirrorMandelbrotBand(pixels, width, height, first, last + 1);
    if (mirrored) {
      const [from, to] = mirrored;
      painted += to - from;
      onBand(pixels, from, to);
    }
  }

  try {
    for (let index = 0; index < count && active; index++) {
      const workerStartedAt = now();
      const worker = workerPool ? workerPool.take() : createWorker();
      busy.add(worker);
      const timing = { id: index + 1, durationMs: null, instructions: 0, finished: false };
      timings.push(timing);
      let batch;
      worker.onmessage = ({ data }) => {
        if (!active || timing.finished || data.renderId !== frame.renderId) return;
        if (data.error) { fail(data.error); return; }
        if (data.fromPixel !== batch.fromPixel || data.toPixel !== batch.toPixel
            || !(data.pixels instanceof ArrayBuffer) || data.pixels.byteLength !== (batch.toPixel - batch.fromPixel) * 4
            || !Number.isSafeInteger(data.instructions) || data.instructions < 1) {
          fail(new Error('Поток вернул некорректную порцию пикселей или счётчик инструкций'));
          return;
        }
        acceptPixels(batch, data.pixels);
        if (!active) return;
        timing.durationMs = now() - workerStartedAt;
        timing.instructions += data.instructions;
        if (cursor < total) {
          batch = postBatch(worker);
        } else {
          timing.finished = true;
          busy.delete(worker);
          if (workerPool) workerPool.release(worker);
          else worker.terminate();
          remaining--;
        }
        if (!active) return;
        onProgress(Math.floor(painted / height * 100), count, metrics());
        if (active && remaining === 0) {
          active = false;
          onComplete(pixels, metrics());
        }
      };
      worker.onerror = () => {
        if (!timing.finished) fail(new Error('Ошибка потока расчёта Мандельброта. Нажмите «Сбросить вид».'));
      };
      batch = postBatch(worker);
    }
  } catch (error) { fail(error); }
  return { cancel };
}
