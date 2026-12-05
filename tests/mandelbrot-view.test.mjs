import test from 'node:test';
import assert from 'node:assert/strict';
import { MandelbrotView, PLANE, zoomPlane, renderRows, iterationLimit } from '../dist/mandelbrot.mjs';

function canvas() {
  const calls = [];
  const ctx = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
  return { width: 640, height: 480, calls, getContext: () => ctx };
}

function view() {
  return Object.assign(Object.create(MandelbrotView.prototype), {
    active: true, background: {}, orbitBackground: {}, orbitRenderVersion: 0,
    plane: { ...PLANE }, selected: { re: 0, im: 1 },
    steps: { value: '4', checkValidity: () => true }, threads: { value: '10' },
    canvas: canvas(), orbitCanvas: canvas(), orbitStatus: {}, status: {}
  });
}

test('a stale GPU frame can neither publish pixels nor start a CPU fallback', async () => {
  for (const outcome of ['resolve', 'reject']) {
    const v = view();
    const pending = Promise.withResolvers();
    let signal;
    v.renderVersion = 1;
    v.gpu = { render: request => { signal = request.signal; return pending.promise; } };
    v.setBackend = v.resetMetrics = () => {};
    v.finishFrame = v.renderOnCpu = () => assert.fail('superseded frames must not affect the new calculation');
    const done = v.renderOnGpu({ version: 1 });
    v.renderJob.cancel();
    v.renderVersion++;
    pending[outcome](new Error('GPU reply from a cancelled frame'));
    await done;
    assert.equal(signal.aborted, true);
  }
});

test('the orbit overview keeps the initial bounds when the main canvas is zoomed and panned', () => {
  const v = view();
  v.drawOrbit();
  const overview = [...v.orbitCanvas.calls], initialMain = [...v.canvas.calls];
  v.plane = zoomPlane(PLANE, { re: -0.75, im: 0.1 }, 1e9);
  v.canvas.calls.length = v.orbitCanvas.calls.length = 0;
  v.drawOrbit();
  assert.deepEqual(v.orbitCanvas.calls, overview);
  assert.notDeepEqual(v.canvas.calls, initialMain);
  assert.match(v.orbitStatus.textContent, /4/);
});

test('the overview updates step count and clears while a new background is still rendering', () => {
  const v = view();
  v.background = null;
  v.drawOrbit();
  assert.ok(v.orbitCanvas.calls.some(([name]) => name === 'arc'));
  v.orbitCanvas.calls.length = 0;
  v.steps.value = '2';
  v.drawOrbit();
  assert.match(v.orbitStatus.textContent, /2/);
  assert.equal(v.orbitCanvas.calls.filter(([name]) => name === 'arc').length, 2);
  v.orbitCanvas.calls.length = 0;
  v.resetOrbit();
  assert.equal(v.selected, null);
  assert.deepEqual(v.orbitCanvas.calls[0], ['putImageData', v.orbitBackground, 0, 0]);
  assert.ok(!v.orbitCanvas.calls.some(([name]) => name === 'arc'));
  assert.match(v.orbitStatus.textContent, /Выберите/);
});

test('the overview renders and caches the Mandelbrot raster at the original scale beneath the orbit', t => {
  const previousImageData = Object.getOwnPropertyDescriptor(globalThis, 'ImageData');
  globalThis.ImageData = class {
    constructor(data, width, height) { Object.assign(this, { data, width, height }); }
  };
  t.after(() => {
    if (previousImageData) Object.defineProperty(globalThis, 'ImageData', previousImageData);
    else delete globalThis.ImageData;
  });
  const v = view();
  v.orbitBackground = null;
  v.orbitCanvas.width = 32;
  v.orbitCanvas.height = 24;
  v.plane = zoomPlane(PLANE, { re: -0.75, im: 0.1 }, 1e9);
  let request, starts = 0;
  const startRender = options => { starts++; request = options; return { cancel() {} }; };
  v.renderOrbitBackground(startRender);
  v.renderOrbitBackground(startRender);
  assert.equal(starts, 1);
  assert.deepEqual(request.plane, PLANE);
  assert.equal(request.limit, iterationLimit(PLANE));
  const pixels = new Uint8ClampedArray(request.width * request.height * 4);
  renderRows(pixels, request.width, request.height, 0, request.height, request.plane, request.limit);
  request.onComplete(pixels);
  const cached = v.orbitBackground;
  assert.equal(cached.data, pixels);
  assert.ok(new Set(pixels).size > 10); // A coloured fractal, rather than a uniform background.
  assert.deepEqual(v.orbitCanvas.calls[0], ['putImageData', cached, 0, 0]);
  assert.ok(v.orbitCanvas.calls.some(([name]) => name === 'arc'));
  v.resetOrbit();
  assert.equal(v.orbitBackground, cached);
  v.renderOrbitBackground(startRender);
  assert.equal(starts, 1);
  assert.equal(v.orbitRenderJob, null);
});
