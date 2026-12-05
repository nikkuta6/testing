const WORKGROUP_SIZE = 8;

// The raster mode of programs/mandelbrot.lang, evaluated in WebGPU f32 arithmetic.
const shader = /* wgsl */ `
struct Camera {
  origin: vec2<f32>,
  step: vec2<f32>,
  size: vec2<u32>,
  limit: u32,
  padding: u32,
}

@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var<storage, read_write> pixels: array<u32>;

fn shade(point: vec2<f32>) -> u32 {
  let cr = point.x;
  let ci = point.y;
  let shifted = cr - 0.25;
  let q = shifted * shifted + ci * ci;
  let center = cr + 1.0;
  let interior = 0xff140c0au;
  if (q * (q + cr - 0.25) < 0.25 * ci * ci || center * center + ci * ci < 0.0625) {
    return interior;
  }

  var zr = 0.0;
  var zi = 0.0;
  for (var iteration = 1u; iteration <= camera.limit; iteration += 1u) {
    let nextRe = zr * zr - zi * zi + cr;
    zi = 2.0 * zr * zi + ci;
    zr = nextRe;
    let magnitude = zr * zr + zi * zi;
    if (magnitude > 4.0) {
      let smoothEscape = f32(iteration) + 1.0 - log2(log(magnitude) / 2.0);
      let phase = smoothEscape * 0.12;
      let angles = vec3<f32>(phase, phase + 2.0, phase + 4.0);
      let channels = vec3<u32>(floor(vec3<f32>(128.0) + 110.0 * cos(angles) + vec3<f32>(0.5)));
      return 0xff000000u | channels.r | (channels.g << 8u) | (channels.b << 16u);
    }
  }
  return interior;
}

@compute @workgroup_size(${WORKGROUP_SIZE}, ${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (any(id.xy >= camera.size)) {
    return;
  }
  let point = camera.origin + vec2<f32>(id.xy) * camera.step;
  pixels[id.y * camera.size.x + id.x] = shade(point);
}
`;

function cameraUniforms(width, height, plane, limit) {
  const bytes = new ArrayBuffer(32);
  new Float32Array(bytes, 0, 4).set([
    plane.left, plane.top, (plane.right - plane.left) / width, (plane.bottom - plane.top) / height
  ]);
  new Uint32Array(bytes, 16, 3).set([width, height, limit]);
  return bytes;
}

function abortIfCancelled(signal) {
  if (signal?.aborted) throw new DOMException('Расчёт WebGPU отменён', 'AbortError');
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
    const size = width * height * 4;
    let parameters, raster, readback;
    const cancelReadback = () => readback?.destroy();
    signal?.addEventListener('abort', cancelReadback, { once: true });
    try {
      const scopes = ['validation', 'out-of-memory', 'internal'];
      for (const scope of scopes) device.pushErrorScope(scope);
      let errors;
      try {
        parameters = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        raster = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        readback = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        device.queue.writeBuffer(parameters, 0, cameraUniforms(width, height, plane, limit));

        const binding = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: parameters } },
            { binding: 1, resource: { buffer: raster } }
          ]
        });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, binding);
        pass.dispatchWorkgroups(Math.ceil(width / WORKGROUP_SIZE), Math.ceil(height / WORKGROUP_SIZE));
        pass.end();
        encoder.copyBufferToBuffer(raster, 0, readback, 0, size);
        device.queue.submit([encoder.finish()]);
      } finally {
        // Pop before the first await so simultaneous frames cannot interleave error scopes.
        errors = scopes.map(() => device.popErrorScope().catch(error => error));
      }
      const [scopedErrors, mapping] = await Promise.all([
        Promise.all(errors),
        readback.mapAsync(GPUMapMode.READ).catch(error => error)
      ]);
      abortIfCancelled(signal);
      const error = scopedErrors.find(Boolean) ?? mapping;
      if (error) throw error;
      // Copy before destroying the mapping. Packed u32 values contain little-endian RGBA bytes.
      return new Uint8ClampedArray(readback.getMappedRange().slice(0));
    } catch (error) {
      abortIfCancelled(signal);
      throw state.loss ?? new Error('Ошибка расчёта WebGPU: ' + error.message, { cause: error });
    } finally {
      signal?.removeEventListener('abort', cancelReadback);
      readback?.destroy();
      raster?.destroy();
      parameters?.destroy();
    }
  }
}
