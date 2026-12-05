import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker as NodeWorker } from 'node:worker_threads';
import { MandelbrotWorkers, splitRegions, startMandelbrotRender } from '../dist/mandelbrot-pool.mjs';
import { PLANE, renderRows, zoomPlane } from '../dist/mandelbrot.mjs';

const asymmetricPlane = { ...PLANE, top: 1.5 };

test('ten regions cover every row exactly once, including uneven image heights', () => {
  for (const height of [1, 7, 479, 480, 481]) {
    const regions = splitRegions(height, 10);
    assert.equal(regions.length, Math.min(10, height));
    assert.equal(regions[0].fromRow, 0);
    assert.equal(regions.at(-1).toRow, height);
    regions.forEach((region, i) => {
      assert.ok(region.toRow > region.fromRow);
      if (i) assert.equal(region.fromRow, regions[i - 1].toRow);
    });
    const sizes = regions.map(r => r.toRow - r.fromRow);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
  }
  for (const threads of [0, -1, 1.5, 11, 32, NaN]) assert.throws(() => splitRegions(480, threads), RangeError);
});

function fixture(threads = 10, now = () => performance.now(), plane = asymmetricPlane, height = 23) {
  const workers = [], progress = [], completed = [], errors = [], snapshots = [], results = [];
  const job = startMandelbrotRender({ width: 4, height, threads, plane, limit: 80,
    now,
    createWorker() {
      const worker = { terminated: false, postMessage(data) { this.request = data; },
        terminate() { this.terminated = true; } };
      workers.push(worker);
      return worker;
    },
    onProgress: (percent, count, metrics) => { progress.push(percent); snapshots.push(metrics); },
    onComplete: (pixels, metrics) => { completed.push(pixels); results.push(metrics); }, onError: error => errors.push(error)
  });
  return { workers, progress, completed, errors, job, snapshots, results };
}

function send(worker, fromRow = worker.request.fromRow, toRow = worker.request.toRow) {
  const { width } = worker.request;
  const pixels = new Uint8ClampedArray((toRow - fromRow) * width * 4);
  for (let y = fromRow; y < toRow; y++) pixels.fill(y, (y - fromRow) * width * 4, (y - fromRow + 1) * width * 4);
  worker.onmessage({ data: { renderId: worker.request.renderId, fromRow, toRow, pixels: pixels.buffer } });
}

test('only idle workers carry over to the next viewport; late replies cannot paint it', () => {
  const created = [], bands = [], complete = [];
  const pool = new MandelbrotWorkers(() => {
    const worker = { postMessage(request) { this.request = request; }, terminate() { this.terminated = true; } };
    created.push(worker);
    return worker;
  });
  const render = threads => startMandelbrotRender({
    width: 4, height: 8, plane: asymmetricPlane, limit: 80, threads, workerPool: pool,
    onBand: (_, from, to) => bands.push([from, to]), onComplete: () => complete.push(true),
    onError: error => assert.fail(error)
  });
  const first = render(3);
  const [idle, busy, otherIdle] = created;
  const staleRender = idle.request.renderId;
  send(idle);
  send(otherIdle);
  first.cancel();
  assert.equal(busy.terminated, true);
  const second = render(1);
  assert.equal(created.length, 3);
  assert.equal(otherIdle.terminated, true);
  const late = { renderId: staleRender, fromRow: 0, toRow: 2, pixels: new ArrayBuffer(32) };
  idle.onmessage({ data: late });
  idle.onmessage({ data: { renderId: staleRender, error: 'cancelled' } });
  assert.equal(bands.length, 2);
  assert.equal(complete.length, 0);
  send(idle);
  second.cancel(); // An old handle cannot terminate a worker returned to the pool.
  assert.equal(complete.length, 1);
  assert.ok(!idle.terminated);
  pool.clear();
  assert.ok(created.every(worker => worker.terminated));
});

test('independent workers assemble out-of-order regions and progress counts actual rows', () => {
  const f = fixture();
  assert.equal(f.workers.length, 10);
  for (const worker of [...f.workers].reverse()) send(worker);
  assert.equal(f.completed.length, 1);
  assert.equal(f.errors.length, 0);
  assert.equal(f.progress.at(-1), 100);
  assert.ok(f.progress.every((p, i) => !i || p >= f.progress[i - 1]));
  for (let y = 0; y < 23; y++) assert.equal(f.completed[0][y * 4 * 4], y);
  assert.ok(f.workers.every(w => w.terminated));
});

test('the pool calculates unique rows and fills symmetric band pairs without duplicating the axis', () => {
  for (const height of [1, 2, 3, 22, 23, 480]) {
    const f = fixture(4, () => 0, PLANE, height);
    assert.equal(f.job.regions.at(-1).toRow, Math.floor(height / 2) + 1);
    for (const worker of [...f.workers].reverse()) send(worker);
    assert.equal(f.completed.length, 1);
    assert.equal(f.progress.at(-1), 100);
    for (let row = 0; row < height; row++) {
      assert.equal(f.completed[0][row * 16], Math.min(row, height - row));
    }
  }
});

test('cancel terminates the whole pool and ignores queued messages from the previous view', () => {
  const f = fixture();
  send(f.workers[0]);
  const count = f.progress.length;
  f.job.cancel();
  for (const worker of f.workers) send(worker);
  assert.ok(f.workers.every(w => w.terminated));
  assert.equal(f.completed.length, 0);
  assert.equal(f.progress.length, count);
  assert.equal(f.snapshots.length, count);
  assert.equal(f.results.length, 0);
});

test('render metrics time each worker, compare only complete regions and finish with the full raster', () => {
  let time = 0;
  const f = fixture(3, () => time);
  time = 10;
  send(f.workers[0], 0, 1);
  assert.equal(f.snapshots.at(-1).elapsedMs, 10);
  assert.equal(f.snapshots.at(-1).completed, 0);
  assert.equal(f.snapshots.at(-1).fastest, null);
  assert.equal(f.snapshots.at(-1).slowest, null);
  time = 25;
  send(f.workers[1]);
  const first = f.snapshots.at(-1);
  assert.equal(first.completed, 1);
  assert.equal(first.fastest.id, 2);
  time = 40;
  send(f.workers[2]);
  time = 80;
  send(f.workers[0], 1);
  const result = f.results[0];
  assert.equal(result.elapsedMs, 80);
  assert.equal(result.threads, 3);
  assert.equal(result.completed, 3);
  assert.deepEqual(result.workers.map(w => w.durationMs), [80, 25, 40]);
  assert.equal(result.fastest.id, 2);
  assert.equal(result.slowest.id, 1);
  assert.equal(first.completed, 1);
  assert.equal(first.workers.length, 1);
  assert.equal(f.completed.length, 1);
  time = 100;
  send(f.workers[0]);
  assert.equal(f.results.length, 1);
});

test('a replacement render has its own clock, worker count and rankings', () => {
  let time = 0;
  const previous = fixture(3, () => time);
  time = 10;
  send(previous.workers[0]);
  previous.job.cancel();
  const next = fixture(1, () => time);
  time = 17;
  send(next.workers[0]);
  assert.equal(next.results[0].elapsedMs, 7);
  assert.equal(next.results[0].threads, 1);
  assert.equal(next.results[0].fastest.id, 1);
  assert.equal(next.results[0].slowest.id, 1);
});

test('one worker error or an overlapping band cancels all regions', () => {
  for (const failure of ['error', 'overlap', 'buffer']) {
    const f = fixture();
    const worker = f.workers[0];
    if (failure === 'error') worker.onerror({});
    else if (failure === 'overlap') send(worker, 1, 2);
    else worker.onmessage({ data: { fromRow: 0, toRow: 1, pixels: new ArrayBuffer(1) } });
    assert.equal(f.errors.length, 1);
    assert.equal(f.completed.length, 0);
    assert.ok(f.workers.every(w => w.terminated));
  }
});

test('one and ten regions execute the language program and produce identical pixels after zoom', () => {
  for (const plane of [PLANE, zoomPlane(PLANE, { re: -0.75, im: 0.1 }, 128)]) {
    const single = new Uint8ClampedArray(21 * 23 * 4);
    renderRows(single, 21, 23, 0, 23, plane, 160);
    const parallel = new Uint8ClampedArray(single.length);
    for (const region of splitRegions(23, 10)) renderRows(parallel, 21, 23, region.fromRow, region.toRow, plane, 160);
    assert.deepEqual(parallel, single);
  }
});

test('ten real worker threads each run their own Wasm VM and return the same raster', async t => {
  const width = 21, height = 23, limit = 160;
  const expected = new Uint8ClampedArray(width * height * 4);
  renderRows(expected, width, height, 0, height, PLANE, limit);
  let job;
  t.after(() => job?.cancel());
  const actual = await new Promise((resolve, reject) => {
    job = startMandelbrotRender({ width, height, threads: 10, plane: PLANE, limit,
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
      }, onComplete: resolve, onError: reject
    });
  });
  assert.deepEqual(actual, expected);
  assert.equal(job.regions.length, 10);
});
