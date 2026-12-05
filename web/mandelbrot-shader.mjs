import { fixedShader, fixedWords } from './mandelbrot-fixed.mjs';

export const WORKGROUP_SIZE = 8;

const globals = new Map([
  ['resultStep', 'i32'], ['resultSmooth', 'f32'], ['resultR', 'i32'],
  ['resultG', 'i32'], ['resultB', 'i32']
]);
const operators = new Map([
  ['ADD', '+'], ['SUB', '-'], ['MUL', '*'], ['DIV', '/'],
  ['LT', '<'], ['LE', '<='], ['GT', '>'], ['GE', '>='], ['EQ', '=='], ['NE', '!=']
]);
const wideArithmetic = new Map([['ADD', 'wide_add'], ['SUB', 'wide_sub'], ['MUL', 'wide_mul']]);

function unsupported(op) {
  throw new Error('Байт-код Мандельброта не поддерживается в WebGPU: ' + op);
}

function convert(value, type) {
  if (value.type === type) return value.code;
  if (value.type === 'literal') {
    if (type === 'Wide') return 'Wide(' + fixedWords(value.code).map(word => word + 'u').join(', ') + ')';
    if (type === 'bool') return String(value.code !== 0);
    if (type === 'i32' && (!Number.isInteger(value.code) || value.code < -(2 ** 31) || value.code >= 2 ** 31)) {
      unsupported('литерал ' + value.code);
    }
    return type + '(' + value.code + ')';
  }
  if (type === 'bool') {
    if (value.type === 'Wide') return 'any(' + value.code + ' != Wide(0u))';
    return '(' + value.code + ' != ' + value.type + '(0))';
  }
  if (value.type === 'bool') return convert({ type: 'i32', code: 'i32(' + value.code + ')' }, type);
  if (type === 'Wide' && value.type === 'i32') return 'wide_from_int(' + value.code + ')';
  if (value.type === 'Wide' && type === 'f32') return 'wide_to_float(' + value.code + ')';
  if (value.type === 'Wide' || type === 'Wide') return unsupported(value.type + ' → ' + type);
  return type + '(' + value.code + ')';
}

function binary(op, operand, left, right, floatType) {
  if (op === 'AND' || op === 'OR') {
    return { type: 'bool', code: '(' + convert(left, 'bool') + (op === 'AND' ? ' && ' : ' || ')
      + convert(right, 'bool') + ')' };
  }
  const operator = operators.get(op);
  if (!operator) return unsupported(op);
  if (operand !== null && operand !== 'int' && operand !== 'float') return unsupported(operand);
  const types = [left.type, right.type];
  const type = operand === 'int' ? 'i32' : types.includes('f32') ? 'f32'
    : types.includes('Wide') ? 'Wide'
    : operand === 'float' || [left, right].some(value => value.type === 'literal' && !Number.isInteger(value.code))
      ? floatType : 'i32';
  const a = convert(left, type), b = convert(right, type);
  const comparison = operand === null;
  if (type !== 'Wide') return { type: comparison ? 'bool' : type, code: '(' + a + ' ' + operator + ' ' + b + ')' };
  if (wideArithmetic.has(op)) return { type, code: wideArithmetic.get(op) + '(' + a + ', ' + b + ')' };
  if (op === 'DIV') return unsupported(op + ' Wide');
  const equal = 'all(' + a + ' == ' + b + ')';
  const less = 'wide_lt(' + a + ', ' + b + ')';
  const greater = 'wide_lt(' + b + ', ' + a + ')';
  return { type: 'bool', code: { EQ: equal, NE: '!' + equal, LT: less, LE: '!' + greater,
    GT: greater, GE: '!' + less }[op] };
}

// Emit structured WGSL from the scalar instructions and branch shapes used by sample and palette.
// Names are assigned from compiler slots, never interpolated from source identifiers.
function compileFunction(name, bytecode, parameterTypes, floatType) {
  const [entry, locals] = bytecode[0];
  if (entry !== 'ENTER') return unsupported(entry);
  const slots = new Map(Array.from(globals, ([key, type]) => [key, { code: key, type }]));
  for (const [index, local] of locals.entries()) {
    const store = bytecode.find(([op, arg]) => op === 'STORE' && arg[0] === local);
    const type = store?.[1][1];
    if (type !== 'int' && type !== 'float') return unsupported(type);
    slots.set(local, { code: 'v' + index, type: type === 'int' ? 'i32' : floatType });
  }
  const params = [];
  for (let index = parameterTypes.length; index > 0; index--) {
    const [op, [key]] = bytecode[index];
    const slot = slots.get(key);
    if (op !== 'STORE' || !locals.includes(key) || slot.type !== parameterTypes[parameterTypes.length - index]) {
      return unsupported('параметры функции ' + name);
    }
    params.push(slot);
  }
  const slot = key => slots.get(key) ?? unsupported('переменная ' + key);
  const declarations = locals.map(key => {
    const variable = slot(key);
    const arg = params.indexOf(variable);
    return 'var ' + variable.code + ': ' + variable.type + (arg >= 0 ? ' = arg' + arg : '') + ';';
  });

  function block(start, end) {
    const lines = [], stack = [];
    let expressionStart = start;
    const pop = () => stack.pop() ?? unsupported('неполное выражение');
    for (let pc = start; pc < end; pc++) {
      const [op, arg] = bytecode[pc];
      if (op === 'PUSH') {
        if (!Number.isFinite(arg)) return unsupported(op);
        stack.push({ type: 'literal', code: arg });
      } else if (op === 'LOAD') stack.push(slot(arg));
      else if (op === 'STORE') {
        const target = slot(arg[0]);
        if (target.type === 'i32' && arg[1] !== 'int') return unsupported(op);
        const value = pop();
        lines.push(target.code + ' = ' + convert(value, target.type) + ';');
        expressionStart = pc + 1;
      } else if (op === 'CALL') {
        const [builtin, count] = arg;
        if (count !== 1 || !['log', 'cos', 'floor'].includes(builtin)) return unsupported(builtin);
        stack.push({ type: 'f32', code: builtin + '(' + convert(pop(), 'f32') + ')' });
      } else if (op === 'NEG' || op === 'NOT') {
        const value = pop();
        const type = op === 'NOT' ? 'bool' : value.type;
        const code = convert(value, type);
        stack.push(type === 'literal' ? { type, code: -code } : { type, code: type === 'Wide'
          ? 'wide_neg(' + code + ')' : '(' + (op === 'NOT' ? '!' : '-') + code + ')' });
      } else if (op === 'JZ') {
        if (!Number.isInteger(arg) || arg <= pc || arg > end) return unsupported(op);
        const condition = convert(pop(), 'bool');
        if (stack.length !== 0) return unsupported(op);
        const [last, target] = bytecode[arg - 1];
        if (last === 'JMP' && target === expressionStart) {
          lines.push('while (' + condition + ') {', ...block(pc + 1, arg - 1), '}');
        } else if (last === 'JMP' && target > arg && target <= end) {
          lines.push('if (' + condition + ') {', ...block(pc + 1, arg - 1), '} else {', ...block(arg, target), '}');
          pc = target - 1;
          expressionStart = target;
          continue;
        } else {
          lines.push('if (' + condition + ') {', ...block(pc + 1, arg), '}');
        }
        pc = arg - 1;
        expressionStart = arg;
      } else if (op === 'RET' && arg === 'void') {
        lines.push('return;');
        expressionStart = pc + 1;
      } else {
        const right = pop(), left = pop();
        stack.push(binary(op, arg, left, right, floatType));
      }
    }
    if (stack.length) return unsupported('незавершённое выражение');
    return lines;
  }

  const signature = params.map(({ type }, index) => 'arg' + index + ': ' + type).join(', ');
  return ['fn ' + name + '(' + signature + ') {', ...declarations,
    ...block(params.length + 1, bytecode.length), '}'].join('\n');
}

export function compileMandelbrotShader({ sample, palette }) {
  return fixedShader + '\n'
    + Array.from(globals, ([name, type]) => 'var<private> ' + name + ': ' + type + ';').join('\n') + '\n'
    + compileFunction('sample', sample, ['Wide', 'Wide', 'i32'], 'Wide') + '\n'
    + compileFunction('palette', palette, ['f32', 'i32'], 'f32') + /* wgsl */ `

struct Frame {
  size: vec2<u32>,
  limit: i32,
  fromRow: u32,
}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read_write> pixels: array<u32>;
@group(0) @binding(2) var<storage, read> coordinates: array<Wide>;

@compute @workgroup_size(${WORKGROUP_SIZE}, ${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let y = frame.fromRow + id.y;
  if (id.x >= frame.size.x || y >= frame.size.y) { return; }
  sample(coordinates[id.x], coordinates[frame.size.x + y], frame.limit);
  palette(resultSmooth, resultStep);
  pixels[id.y * frame.size.x + id.x] = 0xff000000u | u32(resultR)
      | (u32(resultG) << 8u) | (u32(resultB) << 16u);
}
`;
}
