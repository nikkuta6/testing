package by.pranovich.wasm;

import by.pranovich.testing.runtime.VirtualMachine;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import by.pranovich.wasm.RunService.Joiner;

/** Incremental view of the visible VM frame, captured before each instruction. */
final class DebugTrace {
    static final int CHECKPOINT_INTERVAL = 64;
    private final Scope globals = new Scope();
    private final Scope locals = new Scope();
    private List<Object> lastStack = List.of();

    String record(VirtualMachine vm, int index) {
        boolean checkpoint = index % CHECKPOINT_INTERVAL == 0;
        StringBuilder fields = new StringBuilder();
        globals.record(fields, "variables", vm.globalVariables(), vm.globalArrays(), checkpoint);
        locals.record(fields, "locals", vm.localVariables(), vm.localArrays(), checkpoint);
        List<Object> stack = vm.stackValues();
        if (checkpoint || !stack.equals(lastStack)) {
            Joiner values = new Joiner("[", "]");
            for (Object value : stack) values.add(displayJson(value));
            fields.append(",\"stack\":").append(values);
            lastStack = stack;
        }
        return fields.toString();
    }

    private static String displayJson(Object value) {
        return RunService.quote(VirtualMachine.formatValue(value));
    }

    private static final class Scope {
        // Scalars and array elements are immutable VM numbers. Arrays themselves are copied on first sight.
        private final Map<String, Object> previous = new HashMap<>();

        void record(StringBuilder fields, String name, Map<String, Object> variables,
                    Map<String, Object[]> arrays, boolean checkpoint) {
            Joiner patch = new Joiner("{", "}");
            if (checkpoint) previous.clear();
            previous.keySet().removeIf(key -> {
                if (variables.containsKey(key) || arrays.containsKey(key)) return false;
                patch.add(RunService.quote(key) + ":null");
                return true;
            });
            for (var entry : variables.entrySet()) {
                String key = entry.getKey();
                Object value = entry.getValue();
                if (!Objects.equals(previous.put(key, value), value)) {
                    patch.add(RunService.quote(key) + ":" + displayJson(value));
                }
            }
            for (var entry : arrays.entrySet()) {
                String key = entry.getKey();
                Object[] values = entry.getValue();
                if (previous.get(key) instanceof Object[] old && old.length == values.length) {
                    Joiner cells = new Joiner("{", "}");
                    for (int i = 0; i < values.length; i++) {
                        if (Objects.equals(old[i], values[i])) continue;
                        cells.add("\"" + i + "\":" + displayJson(values[i]));
                        old[i] = values[i];
                    }
                    if (!cells.isEmpty()) patch.add(RunService.quote(key) + ":" + cells);
                } else {
                    Joiner full = new Joiner("[", "]");
                    for (Object value : values) full.add(displayJson(value));
                    patch.add(RunService.quote(key) + ":" + full);
                    previous.put(key, values.clone());
                }
            }
            if (!patch.isEmpty()) fields.append(",\"").append(name).append("\":").append(patch);
        }
    }
}
