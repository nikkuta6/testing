import { loadRuntime } from './wasm-loader.mjs';

const ready = loadRuntime();
self.onmessage = async ({ data }) => {
  try {
    const runtime = await ready;
    if (data.type === 'init') {
      self.postMessage({ type: 'ready', engine: runtime.exports.version() });
    } else if (data.type === 'run') {
      const json = data.debug ? runtime.exports.runDebugCompact(data.source) : runtime.exports.run(data.source, false);
      self.postMessage({ type: 'result', id: data.id, result: JSON.parse(json) });
    }
  } catch (error) {
    self.postMessage({ type: 'error', id: data.id, message: error.message || String(error) });
  }
};
