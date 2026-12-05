import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadRuntime, loadMandelbrotProgram, decodeBand } from '../dist/wasm-loader.mjs';
import { memoryAt } from '../dist/debug-trace.mjs';
import { compileMandelbrotShader } from '../dist/mandelbrot-shader.mjs';

const runtime = await loadRuntime();
const wasm = runtime.exports;
const run = (source, debug = false) => JSON.parse(wasm.run(source, debug));

test('the actual compiled module exports the language and fractal runtimes', () => {
  assert.ok(runtime.module instanceof WebAssembly.Module);
  assert.ok(runtime.instance instanceof WebAssembly.Instance);
  for (const name of ['run', 'orbit', 'sampleEscape', 'renderBand', 'installMandelbrotProgram']) assert.equal(typeof wasm[name], 'function');
  assert.equal(wasm.version(), 'WebAssembly GC');
});

test('a pixel batch crosses row boundaries and reports the bytecode it executed', async () => {
  const source = await loadMandelbrotProgram();
  wasm.installMandelbrotProgram(source);
  const bounds = [-2.5, 1, -1.3125, 1.3125];
  const width = 9, height = 7, limit = 240;
  const all = decodeBand(wasm.renderBand(...bounds, width, height, 0, height, limit));
  const batch = JSON.parse(wasm.renderPixelBatch(...bounds, width, height, 6, 17, limit));
  assert.deepEqual(decodeBand(batch.pixels), all.slice(6 * 4, 17 * 4));
  const point = JSON.parse(wasm.renderPixelBatch(...bounds, width, height, 6, 7, limit));
  assert.ok(Number.isSafeInteger(point.instructions) && point.instructions > 0);
  assert.ok(batch.instructions > point.instructions);
  assert.throws(() => wasm.renderPixelBatch(...bounds, width, height, 6, 6, limit), /диапазон/);
});

test('the GPU shader is generated from the compiler output for the installed language program', async () => {
  const source = await loadMandelbrotProgram();
  try {
    wasm.installMandelbrotProgram(source);
    const normal = JSON.parse(wasm.mandelbrotGpuFunctions());
    const shader = compileMandelbrotShader(normal);
    assert.ok(normal.sample.some(([opcode]) => opcode === 'JZ'));
    assert.match(shader, /fn sample\(arg0: Wide, arg1: Wide, arg2: i32\)/);
    assert.match(shader, /while \(\(v\d+ <= v\d+\)\)/);
    wasm.installMandelbrotProgram(source.replace('    resultR = 10;', '    resultR = 37;'));
    const edited = JSON.parse(wasm.mandelbrotGpuFunctions());
    assert.deepEqual(edited.sample, normal.sample);
    assert.match(compileMandelbrotShader(edited), /resultR = i32\(37\);/);
  } finally {
    wasm.installMandelbrotProgram(source);
  }
});

test('the cardioid and period-two and period-three components bypass the iteration loop', async () => {
  const source = await loadMandelbrotProgram();
  try {
    // Mark points that reach the usual escape-time loop.
    wasm.installMandelbrotProgram(source.replace('    int step = 1;', '    resultStep = 1; return;\n    int step = 1;'));
    for (const [re, im] of [[0, 0], [-1, 0], [-0.12256, 0.74486], [-0.12256, -0.74486], [-1.75488, 0]]) {
      assert.equal(JSON.parse(wasm.sampleEscape(re, im, 200)).iterations, 0);
    }
    for (const im of [-0.85, 0.85]) {
      assert.equal(JSON.parse(wasm.sampleEscape(-0.24, im, 200)).iterations, 1);
    }
  } finally {
    wasm.installMandelbrotProgram(source);
  }
});

test('Wasm preserves comparison direction, recursion, arrays and complex values', () => {
  assert.equal(run('print(5 <= 1, 5 < 1, 5 > 1, 5 >= 1);').output, '0 0 1 1\n');
  assert.equal(run('fun int f(int n) { if n <= 1 { return 1; } return n * f(n - 1); } print(f(5));').output, '120\n');
  assert.equal(run('complex a[] = [1i, 2 + 3i]; print(a, a[1] * conj(a[1]));').output, '[0.0+1.0i, 2.0+3.0i] 13.0+0.0i\n');
});

test('Wasm returns source locations and isolated debug snapshots', () => {
  assert.equal(run('int имя = 2;\nprint(имя);').output, '2\n');
  assert.equal(run('int x = 1;\nprint(missing);').syntaxError.line, 2);
  const debug = run('canvas(80, 60);\ncircle(20, 20, 5);', true);
  assert.equal(debug.steps[0].graphics, 0);
  assert.equal(debug.steps.at(-1).graphics, 2);
  assert.equal(debug.graphics.length, 2);
  assert.ok(debug.lines.includes(2));
});

test('Wasm preserves partial output on failure and starts each run with clean memory', () => {
  const failure = run('int x = 1; print(x);\ncircle(10, 10, 2);\nint bad = 1 / 0;');
  assert.equal(failure.output, '1\n');
  assert.match(failure.runtimeError, /Деление на ноль/);
  assert.equal(failure.runtimeErrorLine, 3);
  assert.equal(failure.graphics.length, 1);
  assert.deepEqual(run('print(2);').variables, {});
});

test('compact trace restores each visible frame, including before a failing instruction', () => {
  const source = [
    'complex __proto__[] = [1i, 0];',
    'fun int f(int n) {',
    '  int local[] = [n, 0];',
    '  if n > 0 { local[1] = f(n - 1); }',
    '  print(n, local[1]); pixel(n, 0, 20, 40, 60);',
    '  __proto__[1] = n + 1i; return n + local[1];',
    '}',
    'canvas(20, 20); int total = f(4);',
    'print(__proto__[total]);'
  ].join('\n');
  const compact = JSON.parse(wasm.runDebugCompact(source));
  const reference = run(source, true);
  assert.equal(compact.runtimeErrorLine, 9);
  assert.match(compact.runtimeError, /вне границ/);
  assert.equal(compact.steps.length, reference.steps.length);
  assert.ok(compact.steps.length > compact.checkpointInterval);
  assert.equal(compact.output, reference.output);
  assert.deepEqual(compact.graphics, reference.graphics);
  assert.deepEqual(compact.variables, reference.variables);
  for (const direction of [1, -1]) {
    for (let ordinal = 0; ordinal < compact.steps.length; ordinal++) {
      const i = direction === 1 ? ordinal : compact.steps.length - ordinal - 1;
      const { pc, out, graphics, ...memory } = reference.steps[i];
      assert.deepEqual(memoryAt(compact, i), memory);
      assert.equal(compact.steps[i].pc, pc);
      assert.equal(compact.steps[i].out, out);
      assert.equal(compact.steps[i].graphics, graphics);
    }
  }
});

test('debugging a large array records changed cells within the history budget', () => {
  const source = 'int a[1000]; int i = 0; while i < 100 { a[i - i] = i; i = i + 1; } print(i);';
  const json = wasm.runDebugCompact(source);
  const result = JSON.parse(json);
  assert.equal(result.runtimeError, null);
  assert.equal(result.output, '100\n');
  assert.equal(result.steps.length, 1412);
  assert.ok(Buffer.byteLength(json) < 500000);
  assert.deepEqual(memoryAt(result, result.steps.length - 1).variables, result.variables);
});

test('the Mandelbrot source runs as an ordinary language program with pixel output', async () => {
  const result = run(await loadMandelbrotProgram());
  assert.equal(result.runtimeError, null);
  assert.equal(result.syntaxError, undefined);
  assert.equal(result.graphics.length, 80 * 60 + 1);
  assert.deepEqual(result.graphics[0], { name: 'canvas', arguments: [80, 60] });
  assert.ok(result.graphics.slice(1).every(command => command.name === 'pixel'));
});

test('editing the language palette changes the Wasm renderer without recompiling Java', async () => {
  const source = await loadMandelbrotProgram();
  try {
    wasm.installMandelbrotProgram(source.replace('    resultR = 10;', '    resultR = 42;'));
    const band = wasm.renderBand(0, 0.01, 0, 0.01, 2, 2, 0, 2, 10);
    assert.deepEqual(Array.from(decodeBand(band).slice(0, 4)), [42, 12, 20, 255]);
  } finally { wasm.installMandelbrotProgram(source); }
});

test('Wasm agrees with every exported JVM regression fixture', async () => {
  const fixtures = JSON.parse(await readFile(new URL('../testing-9a/wasm-runtime/target/parity-fixtures.json', import.meta.url), 'utf8'));
  assert.ok(fixtures.length > 300);
  const failures = [];
  for (const fixture of fixtures) {
    try { assert.deepEqual(run(fixture.source, true), fixture.expected); }
    catch (error) { failures.push({ source: fixture.source, message: error.message }); }
  }
  assert.equal(failures.length, 0, JSON.stringify(failures.slice(0, 3), null, 2));
  console.log('Compared', fixtures.length, 'JVM/Wasm fixtures.');
});
