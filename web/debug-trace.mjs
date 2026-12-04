function patchScope(scope, changes) {
  for (const [name, value] of Object.entries(changes ?? {})) {
    if (value === null) {
      scope.delete(name);
    } else if (Array.isArray(value)) {
      scope.set(name, value.slice());
    } else if (typeof value === 'string') {
      scope.set(name, value);
    } else {
      const cells = scope.get(name);
      for (const [index, cell] of Object.entries(value)) cells[index] = cell;
    }
  }
}

function displayScope(scope) {
  return Object.fromEntries(Array.from(scope, ([name, value]) =>
    [name, Array.isArray(value) ? '[' + value.join(', ') + ']' : value]));
}

/** The UI may jump in either direction. Decode at most one checkpoint interval. */
export function memoryAt(result, index) {
  if (!result.steps[index]) throw new RangeError('Шаг отладчика вне истории');
  if (!result.checkpointInterval) return result.steps[index];
  const variables = new Map(), locals = new Map();
  let stack = [];
  for (let i = index - index % result.checkpointInterval; i <= index; i++) {
    const step = result.steps[i];
    patchScope(variables, step.variables);
    patchScope(locals, step.locals);
    if (step.stack) stack = step.stack;
  }
  return { variables: displayScope(variables), locals: displayScope(locals), stack };
}
