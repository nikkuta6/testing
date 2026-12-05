import { mandelbrotRowCount, mirrorMandelbrotBand } from './mandelbrot-symmetry.mjs';

const MAX_MANDELBROT_THREADS = 10;

/** Non-overlapping horizontal regions; every row belongs to exactly one worker. */
export function splitRegions(height, threads) {
  if (!Number.isInteger(height) || height < 1 || height > 4096
      || !Number.isInteger(threads) || threads < 1 || threads > MAX_MANDELBROT_THREADS) {
    throw new RangeError(`Размер изображения: 1–4096, число потоков: 1–${MAX_MANDELBROT_THREADS}`);
  }
  const count = Math.min(height, threads);
  return Array.from({ length: count }, (_, index) => ({
    fromRow: Math.floor(index * height / count),
    toRow: Math.floor((index + 1) * height / count)
  }));
}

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

/** One independent Wasm VM per region; transfers contain only that region's rows. */
export function startMandelbrotRender({ width, height, threads, plane, limit,
  onProgress = () => {}, onBand = () => {}, onComplete = () => {}, onError = () => {},
  now = () => performance.now(),
  createWorker = newWorker, workerPool }) {
  if (!Number.isInteger(width) || width < 1 || width > 4096) throw new RangeError('Некорректная ширина');
  if (!Number.isInteger(height) || height < 1 || height > 4096) throw new RangeError('Некорректная высота');
  const sampledRows = mandelbrotRowCount(height, plane);
  const regions = splitRegions(sampledRows, threads);
  const renderId = workerPool ? ++renderSequence : undefined;
  const pixels = new Uint8ClampedArray(width * height * 4);
  workerPool?.trim(regions.length);
  const busy = new Set();
  const startedAt = now();
  const timings = [];
  function metrics() {
    const completed = timings.filter(Boolean);
    return {
      elapsedMs: now() - startedAt,
      threads: regions.length,
      completed: completed.length,
      workers: completed.map(timing => ({ ...timing })),
      fastest: completed.reduce((best, timing) => !best || timing.durationMs < best.durationMs ? timing : best, null),
      slowest: completed.reduce((best, timing) => !best || timing.durationMs > best.durationMs ? timing : best, null)
    };
  }
  let active = true, rows = 0, remaining = regions.length;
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
  try {
    for (const [index, region] of regions.entries()) {
      const workerStartedAt = now();
      const worker = workerPool ? workerPool.take() : createWorker();
      busy.add(worker);
      let nextRow = region.fromRow, finished = false;
      worker.onmessage = ({ data }) => {
        if (!active || finished || data.renderId !== renderId) return;
        if (data.error) { fail(data.error); return; }
        if (data.fromRow !== nextRow || !Number.isInteger(data.toRow) || data.toRow <= nextRow
            || data.toRow > region.toRow || !(data.pixels instanceof ArrayBuffer)
            || data.pixels.byteLength !== (data.toRow - nextRow) * width * 4) {
          fail(new Error('Поток вернул некорректную область изображения'));
          return;
        }
        pixels.set(new Uint8ClampedArray(data.pixels), nextRow * width * 4);
        rows += data.toRow - nextRow;
        nextRow = data.toRow;
        onBand(pixels, data.fromRow, data.toRow);
        if (!active) return;
        if (sampledRows < height) {
          const mirrored = mirrorMandelbrotBand(pixels, width, height, data.fromRow, data.toRow);
          if (mirrored) {
            const [from, to] = mirrored;
            rows += to - from;
            onBand(pixels, from, to);
            if (!active) return;
          }
        }
        if (nextRow === region.toRow) {
          finished = true;
          timings[index] = { id: index + 1, ...region, durationMs: now() - workerStartedAt };
          busy.delete(worker);
          if (workerPool) workerPool.release(worker);
          else worker.terminate();
          remaining--;
        }
        onProgress(Math.floor(rows / height * 100), regions.length, metrics());
        if (active && remaining === 0) {
          active = false;
          onComplete(pixels, metrics());
        }
      };
      worker.onerror = () => {
        if (!finished) fail(new Error('Ошибка потока расчёта Мандельброта. Нажмите «Сбросить вид».'));
      };
      worker.postMessage({ renderId, width, height, plane: { ...plane }, limit, ...region });
    }
  } catch (error) { fail(error); }
  return { cancel, regions };
}
