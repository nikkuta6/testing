import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorDraft, readStored, writeStored } from '../web/editor-draft.mjs';
import { BytecodeView, GraphicsView, OutputView } from '../web/replay-view.mjs';

test('revealing an instruction scrolls its pane and waits when the bytecode tab is hidden', () => {
  const pane = { clientHeight: 0, clientTop: 1, scrollTop: 10, getBoundingClientRect: () => ({ top: 20 }) };
  const view = new BytecodeView(pane);
  view.current = { getBoundingClientRect: () => ({ top: 130, bottom: 144 }) };
  view.reveal();
  assert.equal(pane.scrollTop, 10);
  pane.clientHeight = 100;
  view.reveal();
  assert.equal(pane.scrollTop, 33);
  view.current = { getBoundingClientRect: () => ({ top: 3, bottom: 17 }) };
  view.reveal();
  assert.equal(pane.scrollTop, 15);
});

test('opening and editing examples preserves the original draft across reloads', t => {
  const store = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  for (const program of ['print(42);', '']) {
    const draft = new EditorDraft('first run');
    draft.text = program;
    draft.openExample('first example');
    draft.openExample('second example');
    draft.text = 'edited example';
    assert.equal(draft.save(), true);
    const restored = new EditorDraft('first run');
    assert.equal(restored.text, 'edited example');
    restored.restoreProgram();
    assert.equal(restored.text, program);
    restored.save();
    assert.equal(new EditorDraft('first run').text, program);
  }
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, get() { throw Error('Access denied'); }
  });
  assert.equal(readStored('ide_layout_settings'), null);
  assert.equal(writeStored('ide_layout_settings', {}), false);
  const draft = new EditorDraft('my program');
  draft.openExample('example');
  assert.equal(draft.save(), false);
  draft.restoreProgram();
  assert.equal(draft.text, 'my program');
});

test('console appends new output, leaves equal offsets untouched and rewinds the same text node', t => {
  const text = {
    data: '',
    get length() { return this.data.length; },
    appendData(data) { this.data += data; },
    deleteData(start) { this.data = this.data.slice(0, start); }
  };
  globalThis.document = { createTextNode: () => text };
  t.after(() => { delete globalThis.document; });
  const element = { replaceChildren() {} };
  const replace = t.mock.method(element, 'replaceChildren');
  const append = t.mock.method(text, 'appendData');
  const view = new OutputView(element);
  view.load('1\n2\n');
  view.show(2);
  view.show(2);
  view.show(4);
  view.show(2);
  assert.equal(text.data, '1\n');
  view.show(4);
  assert.equal(text.data, '1\n2\n');
  assert.deepEqual(append.mock.calls.map(call => call.arguments[0]), ['1\n', '2\n', '2\n']);
  assert.equal(replace.mock.callCount(), 1);
});

test('canvas only draws new commands going forward and restores the exact prefix going back', () => {
  const log = [];
  const ctx = {
    save() { this.oldFill = this.fillStyle; },
    restore() { this.fillStyle = this.oldFill; },
    fillRect(...args) { log.push(['fill', this.fillStyle, ...args]); },
    strokeRect(...args) { log.push(['rect', this.strokeStyle, ...args]); }
  };
  const canvas = {
    style: { setProperty(_name, value) { this.ratio = Number(value); } },
    getContext: () => ctx,
    set width(value) { this.w = value; ctx.strokeStyle = 'black'; log.length = 0; },
    get width() { return this.w; },
    set height(value) { this.h = value; ctx.strokeStyle = 'black'; log.length = 0; },
    get height() { return this.h; }
  };
  const view = new GraphicsView(canvas, {});
  const commands = [
    ['canvas', 80, 60], ['color', 1, 2, 3], ['rect', 0, 0, 10, 12], ['clear'],
    ['rect', 4, 4, 9, 9], ['canvas', 20, 30], ['rect', 1, 1, 3, 3]
  ].map(([name, ...args]) => ({ name, arguments: args }));
  view.load(commands);
  const states = [];
  const state = () => [canvas.width, canvas.height, ctx.strokeStyle, structuredClone(log)];
  for (let count = 0; count <= commands.length; count++) {
    view.show(count);
    assert.equal(canvas.style.ratio, canvas.width / canvas.height);
    states.push(state());
  }
  assert.equal(states[3][3].at(-1)[1], 'rgb(1,2,3)');
  assert.equal(states[7][3].at(-1)[1], 'black');
  let repaints = 0;
  const draw = view.draw.bind(view);
  view.draw = command => { repaints++; draw(command); };
  view.show(commands.length);
  assert.equal(repaints, 0);
  for (let count = commands.length - 1; count >= 0; count--) {
    view.show(count);
    assert.deepEqual(state(), states[count]);
    repaints = 0;
    view.show(count + 1);
    assert.deepEqual(state(), states[count + 1]);
    assert.equal(repaints, 1);
  }
});
