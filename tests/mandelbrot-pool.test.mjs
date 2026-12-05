import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker as NodeWorker } from 'node:worker_threads';
import { MandelbrotWorkers, startMandelbrotRender } from '../dist/mandelbrot-pool.mjs';
import { PLANE, renderRows, zoomPlane } from '../dist/mandelbrot.mjs';

const asymmetricPlane = { ...PLANE, top: 1.5 };

function fixture({ width = 17, height = 23, threads = 3, plane = asymmetricPlane,
  now = () => performance.now(), pool = false } = {}) {
  const workers = [], jobs = [], progress = [], completed = [], bands = [], errors = [];
  function createWorker() {
    const worker = {
      postMessage(request) { this.request = request; this.pending = true; jobs.push(request); },
      terminate() { this.terminated = true; }
    };
    workers.push(worker);
    return worker;
  }
  const workerPool = pool ? new MandelbrotWorkers(createWorker) : undefined;
  const start = (count = threads) => startMandelbrotRender({
    width, height, threads: count, plane, limit: 80, now, createWorker, workerPool,
    onBand: (_, from, to) => bands.push([from, to]),
    onProgress: (percent, count, metrics) => progress.push({ percent, metrics }),
    onComplete: (pixels, metrics) => completed.push({ pixels, metrics }),
    onError: error => errors.push(error)
  });
  return { workers, jobs, progress, completed, errors, bands, job: start(), start, workerPool };
}

function result(request) {
  const { fromPixel, toPixel, renderId } = request;
  const pixels = new Uint8ClampedArray((toPixel - fromPixel) * 4);
  for (let index = fromPixel; index < toPixel; index++) {
    pixels.fill(index & 255, (index - fromPixel) * 4, (index - fromPixel + 1) * 4);
  }
  return { renderId, fromPixel, toPixel, instructions: 2 * (toPixel - fromPixel), pixels: pixels.buffer };
}

function finishBatch(worker) {
  worker.pending = false;
  worker.onmessage?.({ data: result(worker.request) });
}

function finishAll(fixture) {
  while (!fixture.completed.length && !fixture.errors.length) {
    const worker = fixture.workers.find(entry => entry.pending && !entry.terminated);
    assert.ok(worker, 'work should remain scheduled until the frame is complete');
    finishBatch(worker);
  }
  assert.deepEqual(fixture.errors, []);
}

test('free workers take the next pixels globally in raster order', () => {
  const f = fixture();
  const [fast, slow, other] = f.workers;
  const blockedRequests = [slow.request, other.request];
  const first = fast.request;
  finishBatch(fast);
  assert.equal(fast.request.fromPixel, other.request.toPixel);
  assert.notEqual(fast.request, first);
  assert.deepEqual([slow.request, other.request], blockedRequests);
  finishAll(f);
  assert.equal(f.jobs[0].fromPixel, 0);
  assert.ok(f.jobs.every((job, i) => !i || job.fromPixel === f.jobs[i - 1].toPixel));
  assert.equal(f.jobs.at(-1).toPixel, 17 * 23);
  const snapshot = f.completed[0];
  assert.equal(snapshot.metrics.workers.reduce((sum, worker) => sum + worker.instructions, 0), 2 * 17 * 23);
  for (let i = 0; i < 17 * 23; i++) assert.equal(snapshot.pixels[i * 4], i & 255);
  assert.ok(f.progress.every(({ percent }, i) => !i || percent >= f.progress[i - 1].percent));
  assert.equal(f.progress.at(-1).percent, 100);
});

test('workers mirror only complete rows, including an odd-height frame', () => {
  for (const height of [1, 2, 3, 22, 23]) {
    const f = fixture({ width: 5, height, threads: 4, plane: PLANE });
    finishAll(f);
    const expectedRows = Math.floor(height / 2) + 1;
    assert.equal(f.jobs.at(-1).toPixel, expectedRows * 5);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < 5; x++) {
        const representative = Math.min(y, height - y);
        assert.equal(f.completed[0].pixels[(y * 5 + x) * 4], (representative * 5 + x) & 255);
      }
      assert.equal(f.bands.filter(([from, to]) => from <= y && y < to).length, 1);
    }
  }
});

test('progress snapshots accumulate instructions and compare timings only when a worker finishes', () => {
  let clock = 0;
  const f = fixture({ width: 4, height: 1, threads: 2, now: () => clock });
  const [first, second] = f.workers;
  clock = 10;
  finishBatch(first);
  const progress = f.progress.at(-1).metrics;
  assert.equal(progress.workers[0].instructions, 2);
  assert.equal(progress.workers[0].durationMs, 10);
  assert.equal(progress.completed, 0);
  assert.equal(progress.fastest, null);
  clock = 20;
  finishBatch(first);
  clock = 30;
  finishBatch(first);
  clock = 45;
  finishBatch(second);
  const final = f.completed[0].metrics;
  assert.equal(final.elapsedMs, 45);
  assert.equal(final.completed, 2);
  assert.deepEqual(final.workers.map(worker => worker.instructions), [6, 2]);
  assert.equal(final.fastest.id, 1);
  assert.equal(final.slowest.id, 2);
  assert.equal(progress.workers[0].instructions, 2);
});

test('idle workers are reused and late results cannot affect a new frame', () => {
  const f = fixture({ width: 4, height: 1, threads: 2, pool: true });
  const [idle, busy] = f.workers;
  const stale = result(idle.request);
  finishBatch(idle);
  finishBatch(idle);
  finishBatch(idle);
  f.job.cancel();
  assert.equal(busy.terminated, true);
  const next = f.start(1);
  assert.equal(f.workers.length, 2);
  const progressBefore = f.progress.length;
  idle.onmessage({ data: stale });
  idle.onmessage({ data: { renderId: stale.renderId, error: 'old failure' } });
  assert.equal(f.progress.length, progressBefore);
  finishAll(f);
  assert.equal(f.completed[0].metrics.workers[0].instructions, 8);
  next.cancel();
  assert.equal(idle.terminated, undefined);
  f.workerPool.clear();
  assert.ok(f.workers.every(worker => worker.terminated));
});

test('errors and invalid batch replies stop the pool', () => {
  for (const invalid of ['error', 'range', 'buffer', 'instructions']) {
    const f = fixture();
    const worker = f.workers[0];
    const data = result(worker.request);
    if (invalid === 'error') data.error = 'failed';
    else if (invalid === 'range') data.toPixel++;
    else if (invalid === 'buffer') data.pixels = new ArrayBuffer(1);
    else data.instructions = NaN;
    worker.onmessage({ data });
    assert.equal(f.errors.length, 1);
    assert.equal(f.completed.length, 0);
    assert.equal(f.progress.length, 0);
    assert.ok(f.workers.every(entry => entry.terminated));
  }
});

test('rejects invalid worker counts', () => {
  for (const threads of [0, -1, 1.5, 11, 32, NaN]) assert.throws(() => fixture({ threads }), RangeError);
});

test('ten real Wasm workers produce the reference raster with counted instructions', async () => {
  const width = 21, height = 23, limit = 160;
  for (const plane of [PLANE, zoomPlane(PLANE, { re: -0.75, im: 0.1 }, 128)]) {
    const expected = new Uint8ClampedArray(width * height * 4);
    renderRows(expected, width, height, 0, height, plane, limit);
    const { actual, metrics } = await new Promise((resolve, reject) => {
      startMandelbrotRender({ width, height, threads: 10, plane, limit,
        createWorker() {
          const worker = new NodeWorker(`
            const { parentPort } = require('node:worker_threads');
            globalThis.self = { postMessage: (...args) => parentPort.postMessage(...args) };
            import(${JSON.stringify(new URL('../dist/mandelbrot-worker.mjs', import.meta.url).href)})
              .then(() => parentPort.on('message', data => self.onmessage({ data })))
              .catch(error => { throw error; });
          `, { eval: true });
          worker.on('message', data => worker.onmessage?.({ data }));
          worker.on('error', error => worker.onerror?.(error));
          return worker;
        }, onComplete: (actual, metrics) => resolve({ actual, metrics }), onError: reject
      });
    });
    assert.deepEqual(actual, expected);
    assert.equal(metrics.completed, 10);
    assert.ok(metrics.workers.every(worker => worker.instructions > 0));
  }
});
