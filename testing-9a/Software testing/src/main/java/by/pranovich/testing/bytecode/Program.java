package by.pranovich.testing.bytecode;

import java.util.List;
import java.util.Map;

/** Immutable sequence of instructions ready for execution. */
public final class Program {

    private final List<Instruction> instructions;
    private final List<Integer> sourcePositions;
    private final Map<String, Integer> functionEntries;

    public Program(List<Instruction> instructions) {
        this(instructions, List.of());
    }

    public Program(List<Instruction> instructions, List<Integer> sourcePositions) {
        this(instructions, sourcePositions, Map.of());
    }

    public Program(List<Instruction> instructions, List<Integer> sourcePositions, Map<String, Integer> functionEntries) {
        this.instructions = List.copyOf(instructions);
        this.sourcePositions = List.copyOf(sourcePositions);
        this.functionEntries = Map.copyOf(functionEntries);
    }

    public List<Instruction> instructions() {
        return instructions;
    }

    public int functionEntry(String name) {
        return functionEntries.getOrDefault(name, -1);
    }

    /** Offset in the source of the statement that produced the instruction, or -1 if unknown. */
    public int sourcePosition(int index) {
        return index < sourcePositions.size() ? sourcePositions.get(index) : -1;
    }

    public String disassemble() {
        StringBuilder result = new StringBuilder();
        for (int index = 0; index < instructions.size(); index++) {
            String address = Integer.toString(index);
            result.append("0".repeat(Math.max(0, 4 - address.length())))
                    .append(address).append("  ").append(instructions.get(index)).append('\n');
        }
        return result.toString();
    }

    @Override
    public String toString() {
        return disassemble();
    }
}
