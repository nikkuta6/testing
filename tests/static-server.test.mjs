import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../scripts/serve.mjs';

test('static deployment serves Wasm MIME and does not provide a program execution API', async t => {
  const server = await startServer({ port: 0 });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(origin);
  const html = await page.text();
  assert.match(html, /WebAssembly/);
  const stylesheet = html.match(/<link\s+rel="stylesheet"\s+href="([^"]+)"/);
  assert.ok(stylesheet, 'the IDE loads its stylesheet');
  const styles = await fetch(new URL(stylesheet[1], origin));
  assert.equal(styles.status, 200);
  assert.match(styles.headers.get('content-type'), /^text\/css\b/);
  const binary = await fetch(origin + '/wasm/app.wasm');
  assert.equal(binary.headers.get('content-type'), 'application/wasm');
  assert.deepEqual(Array.from(new Uint8Array(await binary.arrayBuffer()).slice(0, 4)), [0, 97, 115, 109]);
  assert.equal((await fetch(origin + '/api/run', { method: 'POST', body: 'print(1);' })).status, 405);
  assert.equal((await fetch(origin + '/api/run')).status, 404);
  assert.equal((await fetch(origin + '/..%2fpackage.json')).status, 404);
  assert.equal((await fetch(origin + '/%ZZ')).status, 400);
});
