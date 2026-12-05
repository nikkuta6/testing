import { EditorDraft, readStored, writeStored } from './editor-draft.mjs';
import { BytecodeView, GraphicsView, OutputView } from './replay-view.mjs';
import { memoryAt } from './debug-trace.mjs';
import { WasmRunner } from './wasm-client.mjs';

const byId = id => document.getElementById(id);
const oldSettings = readStored('ide_layout_settings');
const settings = readStored('ide_preferences') ?? {};
const fontPreference = settings.fontSize ?? oldSettings?.editorFontSize;
let editorFontSize = Number.isFinite(fontPreference) ? Math.max(8, Math.min(40, fontPreference)) : 15;
let inspectorOpen = settings.inspectorOpen === true;
let debug = null;
let sourceRevision = 0, runRequest = 0;
const starter = 'int x = 2;\nprint(x + 3);\n';
const firstVisit = typeof readStored('ide_program_draft')?.text !== 'string';

function savePreferences() {
  writeStored('ide_preferences', { fontSize: editorFontSize, inspectorOpen });
}

function selectTab(tab) {
  for (const item of tab.parentElement.querySelectorAll('[role="tab"]')) {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
    byId(item.getAttribute('aria-controls')).hidden = !selected;
  }
  delete tab.dataset.updated;
  tab.removeAttribute('aria-label');
  if (tab.id === 'tab-bytecode') bytecodeView.reveal();
}

for (const list of document.querySelectorAll('[role="tablist"]')) {
  const tabs = Array.from(list.querySelectorAll('[role="tab"]'));
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', event => {
      const positions = { ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 };
      if (!(event.key in positions)) return;
      event.preventDefault();
      const next = tabs[positions[event.key]];
      selectTab(next);
      next.focus();
    });
  }
}

function markUpdated(id) {
  const tab = byId(id);
  if (tab.getAttribute('aria-selected') === 'true') return;
  tab.dataset.updated = '';
  tab.setAttribute('aria-label', tab.textContent + ', обновлено');
}

function refreshInspector() {
  const open = inspectorOpen || !!debug;
  byId('inspector').hidden = !open;
  byId('header-fullscreen-btn').setAttribute('aria-expanded', String(open));
  byId('header-fullscreen-btn').disabled = !!debug;
  window.editorInstance?.resize();
  if (open && !byId('bytecode-panel').hidden) bytecodeView.reveal();
}
byId('header-fullscreen-btn').addEventListener('click', () => {
  inspectorOpen = !inspectorOpen;
  refreshInspector();
  savePreferences();
});

const graphicsPanel = byId('win-graphics');
const expandButton = byId('mandelbrot-expand');
let expandOrigin;
function expandGraphics(expand) {
  if (expand) {
    expandOrigin = document.activeElement;
    graphicsPanel.setAttribute('popover', 'manual');
    graphicsPanel.showPopover();
  } else {
    graphicsPanel.hidePopover();
    graphicsPanel.removeAttribute('popover');
  }
  for (const other of document.querySelectorAll('.app-bar, .editor-pane, .result-pane > .pane-head, .result-tabs')) {
    other.inert = expand;
  }
  expandButton.setAttribute('aria-pressed', String(expand));
  expandButton.textContent = expand ? 'Свернуть' : 'Развернуть графику';
  (expand ? expandButton : expandOrigin)?.focus({ preventScroll: true });
}
expandButton.addEventListener('click', () => expandGraphics(!graphicsPanel.matches(':popover-open')));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && graphicsPanel.matches(':popover-open')) {
    event.preventDefault();
    expandGraphics(false);
  }
});

window.idePrint = function(text, styles = {}) {
  const log = document.querySelector('#win-output .console-log');
  const line = document.createElement('p');
  line.className = styles.isSystem ? 'console-line sys-info' : 'console-line';
  line.textContent = text;
  if (styles.color) line.style.color = styles.color;
  if (styles.bold) line.style.fontWeight = 'bold';
  if (styles.size) line.style.fontSize = styles.size;
  log.append(line);
  log.scrollTop = log.scrollHeight;
  markUpdated('tab-output');
  return line;
};

// Подсветка синтаксиса нашего языка (ключевые слова — как в RecursiveDescentParser.isKeyword)
function LangHighlightRules() {
  this.$rules = {
    start: [
      { token: 'comment', regex: '//.*$' },
      { token: 'comment', regex: '/\\*', next: 'comment' },
      { token: 'storage.type', regex: '\\b(?:int|float|complex|void)\\b' },
      { token: 'keyword.control', regex: '\\b(?:if|else|while|fun|return)\\b' },
      { token: 'support.function', regex: '\\b(?:print|sin|cos|cod|tg|ctg|abs|log|floor|max|min|re|im|conj|arg|_pi|_e|canvas|color|line|circle|rect|clear|pixel)\\b' },
      { token: 'constant.numeric', regex: '(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?(?:i\\b)?' },
      { token: 'variable', regex: '[A-Za-z_\\u0400-\\u04FF][\\w\\u0400-\\u04FF]*' },
      { token: 'keyword.operator', regex: '<>|<=|>=|==|&&|\\|\\||[-+*/^!<>=]' },
      { token: 'paren.lparen', regex: '[\\[({]' },
      { token: 'paren.rparen', regex: '[\\])}]' }
    ],
    comment: [
      { token: 'comment', regex: '\\*/', next: 'start' },
      { defaultToken: 'comment' }
    ]
  };
}
function LangMode() {
  this.HighlightRules = LangHighlightRules;
  this.lineCommentStart = '//';
  this.blockComment = { start: '/*', end: '*/' };
}
if (typeof ace !== 'undefined') {
  const oop = ace.require('ace/lib/oop');
  oop.inherits(LangHighlightRules, ace.require('ace/mode/text_highlight_rules').TextHighlightRules);
  oop.inherits(LangMode, ace.require('ace/mode/text').Mode);
}

// Инициализация Ace Editor
if (typeof ace !== 'undefined') {
  const editor = ace.edit("code-editor");
  editor.setTheme("ace/theme/monokai");
  editor.session.setMode(new LangMode());
  editor.setFontSize(editorFontSize);
  editor.setShowPrintMargin(false);
  editor.renderer.setPadding(12);
  editor.renderer.setScrollMargin(10, 10);
  editor.selection.on('changeCursor', () => {
    const { row, column } = editor.getCursorPosition();
    byId('cursor-position').textContent = 'Стр. ' + (row + 1) + ' · Стлб. ' + (column + 1);
  });
  new ResizeObserver(() => editor.resize()).observe(byId('code-editor'));
  const draft = new EditorDraft(starter);
  const examples = { math: `float x = _pi() / 2, sum = 0;
int i = 0;
while (i < 10) {
    sum = sum + (-1) ^ i * x ^ (2 * i + 1) / (2 * i + 1.0)!;
    i = i + 1;
    print(i, sum, sin(x), sin(x) - sum);
}
print(sum);

fun int fact(int n) { if n <= 1 { return 1; } return n * fact(n - 1); }
complex z = 3 + 4i;
print(fact(5), z * conj(z), abs(z));
`, graphics: `canvas(400, 240);
color(40, 110, 220);
rect(20, 20, 360, 200);
circle(200, 120, 70);
color(220, 60, 60);
line(20, 120, 380, 120);
float x = 20;
while x < 380 {
    line(x, 120 - 50 * sin(x / 30), x + 2, 120 - 50 * sin((x + 2) / 30));
    x = x + 2;
}
` };
  const restoreButton = document.getElementById('restore-program-btn');
  let saveTimer, dirty = false;
  function flushDraft() {
    clearTimeout(saveTimer);
    if (!dirty) return;
    const saved = draft.save();
    dirty = !saved;
    document.getElementById('draft-status').textContent = saved ? '' : 'Черновик только в этой вкладке';
  }
  function displayDraft() {
    editor.setValue(draft.text, -1);
    restoreButton.hidden = draft.program === null;
  }
  function openExample(name) {
    draft.openExample(examples[name]);
    displayDraft();
    dirty = true;
    flushDraft();
    editor.focus();
  }
  displayDraft();
  const select = document.getElementById('example-select');
  select.addEventListener('change', () => {
    if (select.value) openExample(select.value);
    select.value = '';
  });
  restoreButton.addEventListener('click', () => {
    draft.restoreProgram();
    displayDraft();
    dirty = true;
    flushDraft();
    editor.focus();
  });
  window.addEventListener('pagehide', flushDraft);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushDraft(); });
  editor.commands.addCommand({
    name: 'run',
    bindKey: { win: 'Ctrl-Enter', mac: 'Cmd-Enter' },
    exec: () => window.runProgram()
  });
  [['debugStart', 'F5', () => debugStart()],
   ['debugStop', 'Shift-F5', () => debugStop()],
   ['debugLine', 'F10', () => debugStepLine()],
   ['debugBack', 'Shift-F10', () => debugGo(debug && debug.index - 1)],
   ['debugInstr', 'F11', () => debugGo(debug && debug.index + 1)]
  ].forEach(([name, key, exec]) => editor.commands.addCommand({ name, bindKey: { win: key, mac: key }, exec }));
  // Правка кода делает шаги и маркеры ошибок устаревшими
  editor.session.on('change', () => {
    draft.text = editor.getValue();
    dirty = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushDraft, 350);
    sourceRevision++;
    editor.session.clearAnnotations();
    if (debug) debugStop();
    else clearLineMarkers();
  });
  window.editorInstance = editor;
}

// Цветные маркеры строк: ошибка (красный) и текущий шаг (жёлтый), в коде и на полях
let lineMarkers = [];
function clearLineMarkers() {
  const session = window.editorInstance.session;
  lineMarkers.forEach(m => { session.removeMarker(m.id); session.removeGutterDecoration(m.row, m.gutter); });
  lineMarkers = [];
}
function markLine(line, kind) {
  const editor = window.editorInstance;
  const row = line - 1;
  const Range = ace.require('ace/range').Range;
  const id = editor.session.addMarker(new Range(row, 0, row, 1), 'marker-' + kind, 'fullLine');
  editor.session.addGutterDecoration(row, 'gutter-' + kind);
  lineMarkers.push({ id, row, gutter: 'gutter-' + kind });
  if (row < editor.getFirstVisibleRow() || row > editor.getLastVisibleRow()) editor.scrollToLine(row, true, true, () => {});
}

// Compilation and execution are local to a WebAssembly worker; no source is sent to a server.
const bytecodeView = new BytecodeView(document.getElementById('bytecode-view'));
const outputView = new OutputView(document.querySelector('#win-output .console-log'));
const graphicsView = new GraphicsView(document.getElementById('graphics-canvas'), document.getElementById('graphics-size'));
graphicsView.load();
async function requestRun(debugMode) {
  const request = ++runRequest;
  const revision = sourceRevision;
  if (debug) debugStop();
  const editor = window.editorInstance;
  document.querySelector('#win-output .window-body.console-log').replaceChildren();
  editor.session.clearAnnotations();
  clearLineMarkers();
  if (window.mandelbrotView?.active) window.mandelbrotView.hide();
  graphicsView.load();
  bytecodeView.load('');
  showMemory({}, []);
  byId('run-status').textContent = debugMode ? 'Отладка' : 'Выполнение…';
  for (const tab of document.querySelectorAll('.result-tabs [role="tab"]')) {
    delete tab.dataset.updated;
    tab.removeAttribute('aria-label');
  }

  let result;
  try {
    if (!window.wasmRunner) throw new Error('WebAssembly ещё загружается. Повторите запуск.');
    document.getElementById('runtime-stop-btn').hidden = false;
    result = await window.wasmRunner.run(editor.getValue(), debugMode);
    if (request !== runRequest) return null;
    if (revision !== sourceRevision) {
      byId('run-status').textContent = 'Код изменён';
      outputView.load('');
      window.idePrint('Код изменён. Запустите новую версию.', { isSystem: true });
      return null;
    }
  } catch (e) {
    if (request !== runRequest) return null;
    byId('run-status').textContent = e.name === 'AbortError' ? 'Остановлено' : 'Ошибка';
    window.idePrint('[Система]: ' + e.message, { color: '#ff6b6b', bold: true });
    return null;
  } finally {
    if (request === runRequest) document.getElementById('runtime-stop-btn').hidden = true;
  }

  if (result.syntaxError) {
    const err = result.syntaxError;
    byId('run-status').textContent = 'Ошибка · строка ' + err.line;
    window.idePrint(`Синтаксическая ошибка, строка ${err.line}, позиция ${err.position}: ${err.message}`,
      { color: '#ff6b6b', bold: true });
    editor.session.setAnnotations([{ row: err.line - 1, column: err.position - 1, text: err.message, type: 'error' }]);
    editor.gotoLine(err.line, err.position - 1, true);
    markLine(err.line, 'error');
    return null;
  }
  bytecodeView.load(result.bytecode);
  outputView.load(result.output);
  graphicsView.commands = result.graphics;
  return result;
}

function showMemory(variables, stack, locals = {}) {
  const lines = vars => Object.entries(vars).map(([name, value]) => name + ' = ' + value).join('\n');
  document.getElementById('stack-view').textContent = stack.length ? stack.join('\n') : '(пуст)';
  document.getElementById('globals-view').textContent = lines(variables) || '(нет)';
  document.getElementById('locals-view').textContent = lines(locals) || '(нет)';
}

window.restoreProgramGraphics = () => graphicsView.show(graphicsView.count, true);
document.getElementById('graphics-clear-btn').addEventListener('click', e => {
  e.stopPropagation();
  if (window.mandelbrotView?.active) window.mandelbrotView.resetOrbit();
  else graphicsView.clear();
});

function showRuntimeError(result) {
  const line = result.runtimeErrorLine;
  byId('run-status').textContent = line > 0 ? 'Ошибка · строка ' + line : 'Ошибка';
  if (line > 0) {
    markLine(line, 'error');
    window.editorInstance.session.setAnnotations([
      { row: line - 1, column: 0, text: result.runtimeError, type: 'error' }
    ]);
  }
  const location = line > 0 ? ', строка ' + line : '';
  return window.idePrint('Ошибка выполнения' + location + ': ' + result.runtimeError,
    { color: '#ff6b6b', bold: true });
}

window.runProgram = async function() {
  const result = await requestRun(false);
  if (!result) return;
  showMemory(result.variables, result.stack, result.locals);
  outputView.show();
  graphicsView.show();
  if (result.output) markUpdated('tab-output');
  if (result.graphics.length) markUpdated('tab-graphics');
  byId('run-status').textContent = 'Завершено';
  if (result.runtimeError) showRuntimeError(result);
};

// The Wasm runtime captures VM state before each instruction; the UI can replay it in either direction.
// debug.index === steps.length — программа завершена, показывается итоговое состояние.
function setDebugUi(on) {
  refreshInspector();
  document.getElementById('debug-controls').hidden = !on;
  document.getElementById('debug-start-btn').classList.toggle('active', on);
  byId('debug-start-btn').setAttribute('aria-pressed', String(on));
  if (!on) document.getElementById('debug-status').textContent = '';
}

async function debugStart() {
  const result = await requestRun(true);
  if (!result) return;
  debug = { result, index: -1, previousTab: byId('inspector').querySelector('[aria-selected="true"]') };
  setDebugUi(true);
  debugGo(0);
}

function debugStop() {
  if (!debug) return;
  const restoreFocus = byId('debug-controls').contains(document.activeElement);
  const previousTab = debug.previousTab;
  debug = null;
  byId('run-status').textContent = 'Отладка завершена';
  selectTab(previousTab);
  setDebugUi(false);
  clearLineMarkers();
  bytecodeView.highlight(-1);
  if (restoreFocus) byId('debug-start-btn').focus({ preventScroll: true });
}

function debugGo(index) {
  if (!debug) return;
  const { result } = debug;
  const steps = result.steps;
  const next = Math.max(0, Math.min(index, steps.length));
  if (debug.index === next) return;
  debug.index = next;
  if (debug.errorMessage) {
    debug.errorMessage.remove();
    debug.errorMessage = null;
    byId('run-status').textContent = 'Отладка';
    window.editorInstance.session.clearAnnotations();
  }
  clearLineMarkers();

  const nextOutput = steps[next]?.out ?? result.output.length;
  const nextGraphics = steps[next]?.graphics ?? result.graphics.length;
  if (outputView.text.length !== nextOutput) markUpdated('tab-output');
  if (graphicsView.count !== nextGraphics) markUpdated('tab-graphics');
  if (debug.index < steps.length) {
    const step = steps[debug.index];
    const line = result.lines[step.pc];
    if (line) markLine(line, 'step');
    bytecodeView.highlight(step.pc);
    const { variables, stack, locals } = memoryAt(result, debug.index);
    showMemory(variables, stack, locals);
    outputView.show(step.out);
    graphicsView.show(step.graphics);
    document.getElementById('debug-status').textContent =
      `шаг ${debug.index + 1}/${steps.length}` + (line ? `, строка ${line}` : '');
    return;
  }

  // Конец: итоговая память; при ошибке выполнения красным — строка и инструкция, на которой она случилась
  const last = steps[steps.length - 1];
  const failed = result.runtimeError && last;
  bytecodeView.highlight(failed ? last.pc : -1, 'bc-error');
  showMemory(result.variables, result.stack, result.locals);
  outputView.show();
  graphicsView.show();
  if (result.runtimeError) debug.errorMessage = showRuntimeError(result);
  document.getElementById('debug-status').textContent = 'завершено';
}

// Шаг по строке: до первой инструкции другой строки исходника
function debugStepLine() {
  if (!debug) return;
  const { steps, lines } = debug.result;
  const lineOf = i => lines[steps[i].pc];
  let next = debug.index + 1;
  if (debug.index < steps.length) {
    const current = lineOf(debug.index);
    while (next < steps.length && (lineOf(next) === current || !lineOf(next))) next++;
  }
  debugGo(next);
}

// Масштаб только окна кода
function changeFontSize(delta) {
  editorFontSize = Math.max(8, Math.min(40, editorFontSize + delta));
  window.editorInstance.setFontSize(editorFontSize);
  savePreferences();
}

[['header-run-btn', () => window.runProgram()],
 ['debug-start-btn', () => debug ? debugStop() : debugStart()],
 ['debug-back-btn', () => debugGo(debug.index - 1)],
 ['debug-line-btn', () => debugStepLine()],
 ['debug-instr-btn', () => debugGo(debug.index + 1)],
 ['debug-stop-btn', () => debugStop()],
 ['font-dec-btn', () => changeFontSize(-1)],
 ['font-inc-btn', () => changeFontSize(+1)]
].forEach(([id, action]) => document.getElementById(id).addEventListener('click', e => {
  e.stopPropagation();
  action();
}));

// Ace handles the same keys while typing; the toolbar keeps its own keyboard focus.
document.addEventListener('keydown', event => {
  if (!debug || byId('code-editor').contains(event.target) || event.ctrlKey || event.altKey || event.metaKey) return;
  const key = (event.shiftKey ? 'Shift+' : '') + event.key;
  const actions = {
    F10: debugStepLine, F11: () => debugGo(debug.index + 1),
    'Shift+F10': () => debugGo(debug.index - 1), 'Shift+F5': debugStop
  };
  const action = actions[key];
  if (typeof action === 'function') {
    event.preventDefault();
    action();
  }
});

refreshInspector();
const engineStatus = document.getElementById('engine-status');
window.wasmRunner = new WasmRunner(state => {
  engineStatus.dataset.ready = String(state === 'ready');
  engineStatus.textContent = state === 'ready' ? 'WebAssembly' : state === 'loading' ? 'Загрузка WebAssembly…' : 'WebAssembly: остановлено';
});
window.wasmRunner.ready().then(() => {
  if (firstVisit && sourceRevision === 0 && runRequest === 0 && window.editorInstance?.getValue() === starter) {
    return window.runProgram();
  }
}).catch(error => {
  if (error.name === 'AbortError') return;
  engineStatus.textContent = 'WebAssembly недоступен';
  window.idePrint(error.message, { color: '#ff6b6b', bold: true });
});
document.getElementById('runtime-stop-btn').addEventListener('click', () => window.wasmRunner.cancel());
try {
  const { MandelbrotView } = await import('./mandelbrot.mjs');
  window.mandelbrotView = new MandelbrotView({
    canvas: document.getElementById('graphics-canvas'),
    body: document.querySelector('#win-graphics .graphics-body'),
    button: document.getElementById('mandelbrot-btn'),
    controls: document.getElementById('mandelbrot-controls'),
    steps: document.getElementById('mandelbrot-steps'),
    status: document.getElementById('mandelbrot-status'),
    clearButton: document.getElementById('graphics-clear-btn'),
    onEnter: () => debugStop(),
    onExit: () => window.restoreProgramGraphics()
  });
} catch (error) {
  document.getElementById('mandelbrot-btn').title = error.message;
  window.idePrint(error.message, { color: '#ff6b6b', bold: true });
}
