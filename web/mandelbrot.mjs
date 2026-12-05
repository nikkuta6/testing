import { loadMandelbrotRuntime, decodeBand } from './wasm-loader.mjs';
import { readStored, writeStored } from './editor-draft.mjs';
import { MandelbrotGpu } from './mandelbrot-gpu.mjs';
import { MandelbrotWorkers, startMandelbrotRender } from './mandelbrot-pool.mjs';
import { gpuCameraInRange } from './mandelbrot-fixed.mjs';
import { mandelbrotRowCount } from './mandelbrot-symmetry.mjs';

const { exports: wasm } = await loadMandelbrotRuntime();
const BACKEND_KEY = 'ide_mandelbrot_backend';
const integerFormat = new Intl.NumberFormat('ru-RU');
export const PLANE = Object.freeze({ left: -2.5, right: 1, bottom: -1.3125, top: 1.3125 });
export const MAX_ZOOM = 1e12;

export function pixelToComplex(x, y, width, height, plane = PLANE) {
  return {
    re: plane.left + x / width * (plane.right - plane.left),
    im: plane.top - y / height * (plane.top - plane.bottom)
  };
}

// CSS scales the canvas without resizing its bitmap. Use its displayed bounds for every gesture.
export function clientToComplex(clientX, clientY, bounds, plane = PLANE) {
  if (!bounds.width || !bounds.height) return null;
  return pixelToComplex(clientX - bounds.left, clientY - bounds.top, bounds.width, bounds.height, plane);
}

export function complexToPixel(re, im, width, height, plane = PLANE) {
  return {
    x: (re - plane.left) / (plane.right - plane.left) * width,
    y: (plane.top - im) / (plane.top - plane.bottom) * height
  };
}

export function zoomLevel(plane) {
  return (PLANE.right - PLANE.left) / (plane.right - plane.left);
}

export function zoomPlane(plane, anchor, factor) {
  if (!Number.isFinite(factor) || factor <= 0) throw new RangeError('Zoom factor must be positive');
  const zoom = Math.max(1, Math.min(MAX_ZOOM, zoomLevel(plane) * factor));
  if (zoom === 1) return { ...PLANE };
  const ratio = zoomLevel(plane) / zoom;
  return {
    left: anchor.re + (plane.left - anchor.re) * ratio,
    right: anchor.re + (plane.right - anchor.re) * ratio,
    bottom: anchor.im + (plane.bottom - anchor.im) * ratio,
    top: anchor.im + (plane.top - anchor.im) * ratio
  };
}

export function iterationLimit(plane) {
  return Math.min(6000, 240 + Math.ceil(Math.max(0, Math.log2(zoomLevel(plane)))) * 150);
}

/** Smooth escape time avoids abrupt colour bands; 0 marks no observed escape. */
export function sampleEscape(re, im, limit = 200) {
  return JSON.parse(wasm.sampleEscape(re, im, limit));
}

export function escapeColor(sample) {
  const color = wasm.escapeColor(sample.smooth, sample.iterations !== 0);
  return [color >>> 16 & 255, color >>> 8 & 255, color & 255];
}

export function renderRows(pixels, width, height, fromRow, toRow, plane, limit) {
  for (let row = fromRow; row < toRow; row += 64) {
    const band = wasm.renderBand(plane.left, plane.right, plane.bottom, plane.top,
      width, height, row, Math.min(row + 64, toRow), limit);
    pixels.set(decodeBand(band), row * width * 4);
  }
}

/** z0 = 0; the returned points begin at z1 = C, including the first escaping iterate. */
export function computeOrbit(re, im, limit = 80, { compact = false } = {}) {
  if (!Number.isFinite(re) || !Number.isFinite(im)) throw new RangeError('C must be finite');
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Steps must be 1–1000');
  return JSON.parse(compact ? wasm.orbitCompact(re, im, limit) : wasm.orbit(re, im, limit));
}

function approximatePeriod(points) {
  // Require the last four turns to agree and the candidate cycle to be attracting.
  const tolerance = 1e-8;
  for (let period = 1; period * 4 <= points.length; period++) {
    const start = points.length - period;
    let consistent = true, multiplier = 1;
    for (let i = start; consistent && i < points.length; i++) {
      const point = points[i];
      multiplier *= 2 * Math.hypot(point.re, point.im);
      for (let turn = 1; turn < 4; turn++) {
        const previous = points[i - turn * period];
        if (Math.hypot(point.re - previous.re, point.im - previous.im) > tolerance) {
          consistent = false;
          break;
        }
      }
    }
    if (consistent && multiplier < 0.99) return period;
  }
  return 0;
}

function orbitShape(vertices) {
  if (vertices.length === 1) return 'точка';
  if (vertices.length === 2) return 'отрезок';
  const origin = vertices[0];
  const offsets = vertices.map(point => ({ x: point.re - origin.re, y: point.im - origin.im }));
  const squared = p => p.x * p.x + p.y * p.y;
  const axis = offsets.reduce((a, b) => squared(a) >= squared(b) ? a : b);
  const collinear = offsets.every(p => Math.abs(axis.x * p.y - axis.y * p.x) <= squared(axis) * 1e-8);
  if (collinear) return 'точки на одной прямой';
  return vertices.length === 3 ? 'треугольник' : 'многоугольник';
}

export function orbitSummary(orbit) {
  const { points, escaped, cycle } = orbit;
  if (escaped) return `Выход за |z| = 2 на шаге ${points.length}.`;
  const period = cycle?.period ?? approximatePeriod(points);
  if (!period) return `За ${points.length} шагов цикл не обнаружен, выхода за |z| = 2 нет.`;
  const start = cycle ? cycle.startStep - 1 : points.length - period;
  const shape = orbitShape(points.slice(start, start + period));
  if (!cycle) return `Длина цикла: ${period} (${shape}), приближённая оценка.`;
  return `Длина цикла: ${period} (${shape}). Начало — шаг ${cycle.startStep}, обнаружен на шаге ${cycle.detectedAt}.`;
}

/** Escape step, or 0 when no escape was seen within the limit; this does not prove membership. */
export function escapeIterations(re, im, limit = 200) {
  return sampleEscape(re, im, limit).iterations;
}

export class MandelbrotView {
  constructor({ canvas, body, button, controls, steps, status, clearButton, onEnter, onExit }) {
    Object.assign(this, { canvas, body, button, controls, steps, status, clearButton, onEnter, onExit });
    this.sidebar = document.getElementById('mandelbrot-sidebar');
    this.orbitCanvas = document.getElementById('mandelbrot-orbit-canvas');
    this.orbitStatus = document.getElementById('mandelbrot-orbit-status');
    this.active = false;
    this.selected = null;
    this.background = null;
    this.previewCanvas = document.createElement('canvas');
    this.previewPlane = null;
    this.partialPlane = null;
    this.workerPool = new MandelbrotWorkers();
    this.orbitBackground = null;
    this.orbitRenderJob = null;
    this.orbitRenderVersion = 0;
    this.orbitBackgroundError = '';
    this.plane = { ...PLANE };
    this.renderVersion = 0;
    this.renderJob = null;
    this.backend = document.getElementById('mandelbrot-backend');
    this.backendStatus = document.getElementById('mandelbrot-backend-status');
    this.metrics = document.getElementById('mandelbrot-metrics');
    this.workerTimes = document.getElementById('mandelbrot-worker-times');
    this.backend.value = readStored(BACKEND_KEY) === 'cpu' ? 'cpu' : 'gpu';
    this.gpu = new MandelbrotGpu(error => {
      // An in-flight render handles its own rejection. Recover idle device loss as well.
      if (this.active && !this.renderJob && this.background && this.backend.value === 'gpu'
          && this.backendStatus.dataset.backend === 'gpu') this.queueRender(0, error.message);
    });
    this.backend.addEventListener('change', () => {
      writeStored(BACKEND_KEY, this.backend.value);
      if (this.active) this.queueRender(0);
    });
    button.disabled = false;
    button.addEventListener('click', event => {
      event.stopPropagation();
      if (this.active) { this.hide(); this.onExit(); }
      else this.show();
    });
    canvas.addEventListener('click', event => {
      if (this.suppressClick) { this.suppressClick = false; return; }
      if (!this.active || event.button !== 0 || !this.background) return;
      const point = clientToComplex(event.clientX, event.clientY, canvas.getBoundingClientRect(), this.plane);
      if (!point) return;
      this.selected = point;
      this.drawOrbit();
    });
    canvas.addEventListener('wheel', event => {
      if (!this.active) return;
      event.preventDefault();
      const box = canvas.getBoundingClientRect();
      const anchor = clientToComplex(event.clientX, event.clientY, box, this.plane);
      if (!anchor) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.height : 1);
      this.zoom(Math.exp(-Math.max(-240, Math.min(240, delta)) * 0.0025), anchor);
    }, { passive: false });
    canvas.addEventListener('pointerdown', event => {
      if (!this.active || event.button !== 0 || !event.isPrimary || this.drag) return;
      const anchor = clientToComplex(event.clientX, event.clientY, canvas.getBoundingClientRect(), this.plane);
      if (!anchor) return;
      this.suppressClick = false;
      this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, anchor, plane: this.plane };
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove', event => {
      if (!this.active || this.drag?.id !== event.pointerId) return;
      const dx = event.clientX - this.drag.x, dy = event.clientY - this.drag.y;
      if (!this.suppressClick && dx * dx + dy * dy < 16) return;
      const { anchor, plane } = this.drag;
      const current = clientToComplex(event.clientX, event.clientY, canvas.getBoundingClientRect(), plane);
      if (!current) return;
      this.suppressClick = true;
      const re = anchor.re - current.re, im = anchor.im - current.im;
      this.plane = { left: plane.left + re, right: plane.right + re, bottom: plane.bottom + im, top: plane.top + im };
      this.queueRender();
    });
    const finishDrag = event => {
      if (this.drag?.id !== event.pointerId) return;
      if (event.type !== 'pointerup') this.suppressClick = true;
      this.drag = null;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    };
    canvas.addEventListener('pointerup', finishDrag);
    canvas.addEventListener('pointercancel', finishDrag);
    canvas.addEventListener('lostpointercapture', finishDrag);
    document.getElementById('mandelbrot-zoom-in').addEventListener('click', () => this.zoom(2));
    document.getElementById('mandelbrot-zoom-out').addEventListener('click', () => this.zoom(0.5));
    document.getElementById('mandelbrot-reset-view').addEventListener('click', () => {
      this.plane = { ...PLANE };
      this.queueRender(0);
    });
    this.threads = document.getElementById('mandelbrot-threads');
    this.threadCount = Number(this.threads.value);
    this.threads.addEventListener('change', () => {
      if (!this.threads.checkValidity()) { this.threads.reportValidity(); return; }
      this.threadCount = Number(this.threads.value);
      if (this.active) this.queueRender(0);
    });
    steps.addEventListener('input', () => {
      steps.setCustomValidity('');
      if (!steps.checkValidity()) return;
      if (this.active) this.drawOrbit();
    });
    steps.addEventListener('change', () => {
      if (!steps.checkValidity()) steps.reportValidity();
    });
  }

  show() {
    this.onEnter();
    this.active = true;
    this.selected = null;
    this.controls.hidden = false;
    this.sidebar.hidden = false;
    this.button.classList.add('active');
    this.button.setAttribute('aria-pressed', 'true');
    this.clearButton.textContent = 'Убрать траекторию';
    this.clearButton.title = 'Убрать траекторию, сохранив множество Мандельброта';
    this.body.classList.add('mandelbrot-mode');
    this.canvas.setAttribute('aria-label', 'Множество Мандельброта: щёлкните, чтобы выбрать точку C');
    this.canvas.width = 640;
    this.canvas.height = 480;
    this.canvas.style.setProperty('--canvas-ratio', String(this.canvas.width / this.canvas.height));
    this.updateViewportInfo();
    this.drawOrbitOverview();
    if (this.background && this.backend.value === 'cpu' && this.backendStatus.dataset.backend === 'cpu') this.drawOrbit();
    else this.queueRender(0);
    this.renderOrbitBackground();
  }

  hide() {
    this.capturePartialFrame();
    this.active = false;
    this.renderVersion++;
    clearTimeout(this.renderTimer);
    this.renderJob?.cancel();
    this.workerPool.clear();
    this.renderJob = null;
    this.orbitRenderVersion++;
    this.orbitRenderJob?.cancel();
    this.orbitRenderJob = null;
    if (this.drag && this.canvas.hasPointerCapture(this.drag.id)) this.canvas.releasePointerCapture(this.drag.id);
    this.drag = null;
    this.controls.hidden = true;
    this.sidebar.hidden = true;
    this.button.classList.remove('active');
    this.button.setAttribute('aria-pressed', 'false');
    this.clearButton.textContent = 'Очистить';
    this.clearButton.title = 'Очистить изображение';
    this.body.classList.remove('mandelbrot-mode');
    this.canvas.setAttribute('aria-label', 'Графический вывод программы');
  }

  resetOrbit() {
    this.selected = null;
    this.drawOrbit();
  }

  updateViewportInfo() {
    const zoom = zoomLevel(this.plane);
    const format = value => value.toFixed(Math.min(16, 4 + Math.ceil(Math.log10(Math.max(1, zoom)))));
    document.getElementById('graphics-size').textContent = `×${zoom < 1e5 ? zoom.toFixed(1) : zoom.toExponential(2)} · ${iterationLimit(this.plane)} ит.`;
    document.getElementById('mandelbrot-viewport').textContent =
      `Re: ${format(this.plane.left)}…${format(this.plane.right)} · Im: ${format(this.plane.bottom)}…${format(this.plane.top)}`;
  }

  zoom(factor, anchor) {
    if (!this.active) return;
    const p = this.plane;
    const center = { re: (p.left + p.right) / 2, im: (p.top + p.bottom) / 2 };
    const selectedVisible = this.selected && this.selected.re >= p.left && this.selected.re <= p.right
      && this.selected.im >= p.bottom && this.selected.im <= p.top;
    if ((factor > 1 && zoomLevel(p) >= MAX_ZOOM * 0.999) || (factor < 1 && zoomLevel(p) <= 1)) return;
    this.plane = zoomPlane(p, anchor || (selectedVisible ? this.selected : center), factor);
    this.queueRender();
  }

  // The preview contains only fractal pixels. Axes and the orbit belong to the exact view.
  savePreview(plane, pixels) {
    const target = this.previewCanvas;
    if (target.width !== this.canvas.width) target.width = this.canvas.width;
    if (target.height !== this.canvas.height) target.height = this.canvas.height;
    const ctx = target.getContext('2d');
    if (pixels) ctx.putImageData(pixels, 0, 0);
    else ctx.drawImage(this.canvas, 0, 0);
    this.previewPlane = plane;
    this.partialPlane = null;
  }

  capturePartialFrame() {
    if (this.partialPlane) this.savePreview(this.partialPlane);
  }

  drawPreview() {
    const { width, height } = this.canvas;
    const ctx = this.canvas.getContext('2d');
    ctx.fillStyle = '#0a0c14';
    ctx.fillRect(0, 0, width, height);
    const old = this.previewPlane;
    if (!old) return;
    const next = this.plane;
    const left = Math.max(old.left, next.left), right = Math.min(old.right, next.right);
    const top = Math.min(old.top, next.top), bottom = Math.max(old.bottom, next.bottom);
    if (right <= left || top <= bottom) return;
    const source = complexToPixel(left, top, width, height, old);
    const destination = complexToPixel(left, top, width, height, next);
    const pixelWidth = plane => (right - left) / (plane.right - plane.left) * width;
    const pixelHeight = plane => (top - bottom) / (plane.top - plane.bottom) * height;
    ctx.drawImage(this.previewCanvas, source.x, source.y, pixelWidth(old), pixelHeight(old),
      destination.x, destination.y, pixelWidth(next), pixelHeight(next));
  }

  queueRender(delay = 100, gpuFailure = '') {
    this.capturePartialFrame();
    this.renderJob?.cancel();
    this.renderJob = null;
    this.renderVersion++;
    this.background = null;
    clearTimeout(this.renderTimer);
    this.updateViewportInfo();
    this.drawPreview();
    this.status.textContent = 'Пересчёт точек новой области…';
    this.resetMetrics('Ожидание пересчёта…');
    this.drawOrbitOverview();
    this.renderTimer = setTimeout(() => { if (this.active) this.renderBackground(gpuFailure); }, delay);
  }

  renderBackground(gpuFailure = '') {
    clearTimeout(this.renderTimer);
    this.renderJob?.cancel();
    const { width, height } = this.canvas;
    const plane = this.plane;
    const frame = { width, height, plane, limit: iterationLimit(plane),
      version: ++this.renderVersion, startedAt: performance.now() };
    if (this.backend.value === 'gpu' && !gpuFailure) {
      if (gpuCameraInRange(plane)) {
        this.renderOnGpu(frame);
        return;
      }
      gpuFailure = 'Выбранная область вне диапазона арифметики шейдера (от −4 до 4).';
    }
    this.renderOnCpu(frame, gpuFailure);
  }

  setBackend(backend, reason = '') {
    this.backendStatus.dataset.backend = this.metrics.dataset.backend = backend;
    const name = backend === 'gpu' ? 'Видеокарта (WebGPU)' : 'Процессор (Wasm)';
    const label = reason ? name + ' · ' + reason : name;
    if (this.backendStatus.textContent !== label) this.backendStatus.textContent = label;
    this.threads.disabled = backend === 'gpu';
    this.workerTimes.hidden = backend === 'gpu';
  }

  isCurrent(frame) {
    return this.active && frame.version === this.renderVersion;
  }

  finishFrame(frame, pixels, metrics) {
    this.savePreview(frame.plane, new ImageData(pixels, frame.width, frame.height));
    this.background = this.previewCanvas;
    this.renderJob = null;
    this.drawOrbit();
    this.updateMetrics({ ...metrics, elapsedMs: performance.now() - frame.startedAt }, 'Готово');
  }

  async renderOnGpu(frame) {
    const controller = new AbortController();
    this.renderJob = { cancel: () => controller.abort() };
    this.setBackend('gpu');
    this.resetMetrics('Расчёт WebGPU…');
    this.status.textContent = 'Пересчёт на видеокарте…';
    let pixels;
    try {
      pixels = await this.gpu.render({ ...frame, signal: controller.signal });
    } catch (error) {
      if (!this.isCurrent(frame) || controller.signal.aborted) return;
      this.renderOnCpu(frame, error.message || String(error));
      return;
    }
    if (!this.isCurrent(frame) || controller.signal.aborted) return;
    if (this.gpu.adapterInfo?.isFallbackAdapter) this.setBackend('gpu', 'Резервный адаптер WebGPU.');
    this.finishFrame(frame, pixels, { threads: 0, completed: 0, fastest: null, slowest: null });
  }

  renderOnCpu(frame, reason) {
    const { width, height, plane, limit } = frame;
    this.setBackend('cpu', reason);
    const threads = this.threads.checkValidity() ? Number(this.threads.value) : this.threadCount;
    this.resetMetrics('Отрисовка · 0%', Math.min(threads, width * mandelbrotRowCount(height, plane)));
    this.status.textContent = `Пересчёт на нашем языке · потоков: ${threads} · 0%`;
    let failed = false;
    let progressFrame = 0, pendingProgress;
    const job = startMandelbrotRender({
      width, height, threads, plane, limit, workerPool: this.workerPool,
      onProgress: (progress, count, metrics) => {
        pendingProgress = { progress, count, metrics };
        if (progressFrame) return;
        progressFrame = requestAnimationFrame(() => {
          progressFrame = 0;
          if (!this.isCurrent(frame) || !this.renderJob) return;
          const latest = pendingProgress;
          this.status.textContent = `Пересчёт на нашем языке · потоков: ${latest.count} · ${latest.progress}%`;
          this.updateMetrics(latest.metrics, `Отрисовка · ${latest.progress}%`);
        });
      },
      onBand: (pixels, fromRow, toRow) => {
        if (this.isCurrent(frame)) {
          this.partialPlane = plane;
          const band = pixels.subarray(fromRow * width * 4, toRow * width * 4);
          this.canvas.getContext('2d').putImageData(new ImageData(band, width, toRow - fromRow), 0, fromRow);
        }
      },
      onComplete: (pixels, metrics) => {
        if (this.isCurrent(frame)) this.finishFrame(frame, pixels, metrics);
      },
      onError: error => {
        if (!this.isCurrent(frame)) return;
        failed = true;
        this.renderJob = null;
        this.status.textContent = error.message;
        document.getElementById('mandelbrot-metrics-status').textContent = 'Ошибка · изображение не завершено';
      }
    });
    this.renderJob = failed ? null : job;
  }

  selectedOrbit() {
    if (!this.selected || !this.steps.checkValidity()) return null;
    const point = this.selected;
    const limit = Number(this.steps.value);
    if (this.orbitCache?.point !== point || this.orbitCache.limit !== limit) {
      const orbit = computeOrbit(point.re, point.im, limit, { compact: true });
      this.orbitCache = { point, limit, orbit: { ...orbit, summary: orbitSummary(orbit) } };
    }
    return this.orbitCache.orbit;
  }

  drawOrbit() {
    const { canvas, background } = this;
    if (!this.active) return;
    const orbit = this.selectedOrbit();
    this.drawOrbitOverview(orbit);
    if (!background) return;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(background, 0, 0);
    this.drawAxes(ctx);
    if (!this.selected) {
      this.status.textContent = 'Щелчок — орбита C · Колесо — зум · Перетаскивание — сдвиг';
      return;
    }
    if (!orbit) return;
    const { re, im } = this.selected;
    this.drawOrbitPath(ctx, canvas, this.plane, orbit);
    const digits = Math.min(16, 6 + Math.ceil(Math.log10(Math.max(1, zoomLevel(this.plane)))));
    const number = value => value.toFixed(digits);
    this.status.textContent = `C = ${number(re)} ${im < 0 ? '−' : '+'} ${number(Math.abs(im))}i · `
      + orbit.summary;
  }

  renderOrbitBackground(startRender = startMandelbrotRender) {
    if (this.orbitBackground || this.orbitRenderJob) return;
    const version = ++this.orbitRenderVersion;
    const { width, height } = this.orbitCanvas;
    this.orbitBackgroundError = '';
    this.orbitRenderJob = startRender({
      width, height, threads: 1, plane: PLANE, limit: iterationLimit(PLANE),
      onComplete: pixels => {
        if (!this.active || version !== this.orbitRenderVersion) return;
        this.orbitBackground = new ImageData(pixels, width, height);
        this.orbitRenderJob = null;
        this.drawOrbitOverview();
      },
      onError: error => {
        if (!this.active || version !== this.orbitRenderVersion) return;
        this.orbitRenderJob = null;
        this.orbitBackgroundError = `Не удалось построить фон: ${error.message}`;
        this.drawOrbitOverview();
      }
    });
  }

  drawOrbitOverview(orbit = this.selectedOrbit()) {
    const canvas = this.orbitCanvas, ctx = canvas.getContext('2d');
    if (this.orbitBackground) ctx.putImageData(this.orbitBackground, 0, 0);
    else {
      ctx.fillStyle = '#0a0c14';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    this.drawAxes(ctx, canvas, PLANE);
    if (orbit) {
      this.drawOrbitPath(ctx, canvas, PLANE, orbit);
      this.orbitStatus.textContent = orbit.summary;
    } else {
      this.orbitStatus.textContent = this.selected ? 'Укажите от 1 до 1000 шагов орбиты.'
        : 'Выберите точку C на основном изображении.';
    }
    if (this.orbitBackgroundError) this.orbitStatus.textContent += ` ${this.orbitBackgroundError}`;
  }

  resetMetrics(message, threads = this.threads.disabled ? 0 : this.threadCount) {
    this.updateMetrics({ elapsedMs: null, threads, completed: 0,
      fastest: null, slowest: null }, message);
  }

  updateMetrics(metrics, message) {
    const duration = ms => ms < 1000 ? `${ms.toFixed(1)} мс` : `${(ms / 1000).toFixed(3)} с`;
    const worker = timing => timing ? `№${timing.id} · ${duration(timing.durationMs)}` : '—';
    document.getElementById('mandelbrot-metrics-status').textContent = message;
    document.getElementById('mandelbrot-total-time').textContent = metrics.elapsedMs === null ? '—' : duration(metrics.elapsedMs);
    document.getElementById('mandelbrot-thread-count').textContent = metrics.threads;
    document.getElementById('mandelbrot-completed-count').textContent = `${metrics.completed} / ${metrics.threads}`;
    document.getElementById('mandelbrot-fastest').textContent = worker(metrics.fastest);
    document.getElementById('mandelbrot-slowest').textContent = worker(metrics.slowest);

    if (this.workerTimes.children.length !== metrics.threads) {
      this.workerTimes.replaceChildren(...Array.from({ length: metrics.threads }, (_, index) => {
        const item = document.createElement('li');
        const label = document.createElement('span');
        label.textContent = 'Поток ' + (index + 1);
        item.append(label, document.createElement('span'));
        return item;
      }));
    }
    for (const [index, item] of Array.from(this.workerTimes.children).entries()) {
      const timing = metrics.workers?.[index];
      const measurement = timing?.durationMs == null ? '—'
        : `${duration(timing.durationMs)} · ${integerFormat.format(timing.instructions)} инстр.`;
      if (item.lastElementChild.textContent !== measurement) item.lastElementChild.textContent = measurement;
    }
  }

  drawOrbitPath(ctx, canvas, plane, orbit) {
    const pixels = orbit.points.map(point => complexToPixel(point.re, point.im, canvas.width, canvas.height, plane));
    ctx.beginPath();
    ctx.moveTo(pixels[0].x, pixels[0].y);
    pixels.slice(1).forEach(point => ctx.lineTo(point.x, point.y));
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#10121c';
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.strokeStyle = '#ffcf40';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#ffcf40';
    pixels.slice(1).forEach(point => {
      ctx.beginPath(); ctx.arc(point.x, point.y, 2, 0, Math.PI * 2); ctx.fill();
    });
    const c = pixels[0];
    ctx.beginPath(); ctx.arc(c.x, c.y, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff'; ctx.fill();
    ctx.strokeStyle = '#10121c'; ctx.lineWidth = 2; ctx.stroke();
    ctx.font = 'bold 15px sans-serif';
    ctx.lineWidth = 3; ctx.strokeText('C', c.x + 9, c.y - 9);
    ctx.fillText('C', c.x + 9, c.y - 9);
  }

  drawAxes(ctx, canvas = this.canvas, plane = this.plane) {
    const { width, height } = canvas;
    const origin = complexToPixel(0, 0, width, height, plane);
    ctx.strokeStyle = '#ffffff55'; ctx.lineWidth = 1;
    ctx.beginPath();
    if (origin.y >= 0 && origin.y <= height) { ctx.moveTo(0, origin.y); ctx.lineTo(width, origin.y); }
    if (origin.x >= 0 && origin.x <= width) { ctx.moveTo(origin.x, 0); ctx.lineTo(origin.x, height); }
    ctx.stroke();
    ctx.font = '12px sans-serif'; ctx.fillStyle = '#ffffff';
    ctx.fillText('Re →', width - 35, height - 8);
    ctx.fillText('Im ↑', 8, 17);
  }
}
