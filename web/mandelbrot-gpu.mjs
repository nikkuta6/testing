import { loadMandelbrotRuntime } from './wasm-loader.mjs';
import { cameraCoordinates } from './mandelbrot-fixed.mjs';
import { compileMandelbrotShader, WORKGROUP_SIZE } from './mandelbrot-shader.mjs';
import { mandelbrotRowCount, mirrorMandelbrotBand } from './mandelbrot-symmetry.mjs';

function abortIfCancelled(signal) {
  if (signal?.aborted) throw new DOMException('Расчёт WebGPU отменён', 'AbortError');
}

function withErrorScopes(device, action) {
  const scopes = ['validation', 'out-of-memory', 'internal'];
  for (const scope of scopes) device.pushErrorScope(scope);
  let errors;
  try {
    action();
  } finally {
    // Pop before the first await so simultaneous frames cannot interleave error scopes.
    errors = Promise.all(scopes.map(() => device.popErrorScope().catch(error => error)));
  }
  return errors;
}

export class MandelbrotGpu {
  #initialization;
  #onDeviceLost;
  adapterInfo = null;

  constructor(onDeviceLost = () => {}) {
    this.#onDeviceLost = onDeviceLost;
  }

  #prepare() {
    if (!this.#initialization) {
      this.#initialization = this.#initialize().catch(error => {
        this.#initialization = undefined;
        throw error;
      });
    }
    return this.#initialization;
  }

  async #initialize() {
    const gpu = globalThis.navigator?.gpu;
    if (!gpu) throw new Error('WebGPU недоступен в этом браузере или контексте');
    let adapter;
    try {
      adapter = await gpu.requestAdapter();
    } catch (error) {
      throw new Error('Не удалось получить адаптер WebGPU: ' + error.message, { cause: error });
    }
    if (!adapter) throw new Error('Браузер не нашёл адаптер WebGPU');

    let device;
    try {
      const { exports: runtime } = await loadMandelbrotRuntime();
      const shader = compileMandelbrotShader(JSON.parse(runtime.mandelbrotGpuFunctions()));
      device = await adapter.requestDevice();
      const module = device.createShaderModule({ label: 'Мандельброт', code: shader });
      const diagnostics = await module.getCompilationInfo();
      const shaderError = diagnostics.messages.find(message => message.type === 'error');
      if (shaderError) throw new Error(shaderError.message);
      const pipeline = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module, entryPoint: 'main' }
      });
      const state = { device, pipeline, loss: null };
      this.adapterInfo = adapter.info;
      device.lost.then(info => {
        state.loss = new Error('Устройство WebGPU потеряно' + (info.message ? ': ' + info.message : ''));
        this.#initialization = undefined;
        this.#onDeviceLost(state.loss);
      });
      return state;
    } catch (error) {
      device?.destroy();
      throw new Error('Не удалось запустить WebGPU: ' + error.message, { cause: error });
    }
  }

  async render({ width, height, plane, limit, signal }) {
    abortIfCancelled(signal);
    let state;
    try {
      state = await this.#prepare();
    } catch (error) {
      abortIfCancelled(signal);
      throw error;
    }
    abortIfCancelled(signal);
    if (state.loss) throw state.loss;
    const { device, pipeline } = state;
    const sampledRows = mandelbrotRowCount(height, plane);
    // Bound dispatch work at deep zoom and give cancellation a chance between bands.
    const bandHeight = Math.min(sampledRows, limit > 2400 ? 8 : limit > 1000 ? 32 : sampledRows);
    const size = width * bandHeight * 4;
    const result = new Uint8ClampedArray(width * height * 4);
    let parameters, raster, coordinates, readback;
    const cancelReadback = () => readback?.destroy();
    signal?.addEventListener('abort', cancelReadback, { once: true });
    try {
      let binding;
      const allocation = await withErrorScopes(device, () => {
        const camera = cameraCoordinates(width, height, plane, sampledRows);
        parameters = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        raster = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        coordinates = device.createBuffer({ size: camera.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        readback = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        device.queue.writeBuffer(coordinates, 0, camera);

        binding = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: parameters } },
            { binding: 1, resource: { buffer: raster } },
            { binding: 2, resource: { buffer: coordinates } }
          ]
        });
      });
      const allocationError = allocation.find(Boolean);
      if (allocationError) throw allocationError;
      const frame = new Uint32Array([width, sampledRows, limit, 0]);
      for (let row = 0; row < sampledRows; row += bandHeight) {
        abortIfCancelled(signal);
        const rows = Math.min(bandHeight, sampledRows - row);
        const byteLength = width * rows * 4;
        const dispatch = withErrorScopes(device, () => {
          frame[3] = row;
          device.queue.writeBuffer(parameters, 0, frame);
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginComputePass();
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, binding);
          pass.dispatchWorkgroups(Math.ceil(width / WORKGROUP_SIZE), Math.ceil(rows / WORKGROUP_SIZE));
          pass.end();
          encoder.copyBufferToBuffer(raster, 0, readback, 0, byteLength);
          device.queue.submit([encoder.finish()]);
        });
        const [scopedErrors, mapping] = await Promise.all([
          dispatch, readback.mapAsync(GPUMapMode.READ, 0, byteLength).catch(error => error)
        ]);
        abortIfCancelled(signal);
        const error = scopedErrors.find(Boolean) ?? mapping;
        if (error) throw error;
        // Packed u32 values contain little-endian RGBA bytes.
        result.set(new Uint8ClampedArray(readback.getMappedRange(0, byteLength)), width * row * 4);
        readback.unmap();
      }
      if (sampledRows < height) mirrorMandelbrotBand(result, width, height, 0, sampledRows);
      return result;
    } catch (error) {
      abortIfCancelled(signal);
      throw state.loss ?? new Error('Ошибка расчёта WebGPU: ' + error.message, { cause: error });
    } finally {
      signal?.removeEventListener('abort', cancelReadback);
      readback?.destroy();
      coordinates?.destroy();
      raster?.destroy();
      parameters?.destroy();
    }
  }
}
