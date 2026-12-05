package by.pranovich.wasm;

import by.pranovich.testing.bytecode.FunctionCall;
import by.pranovich.testing.bytecode.Instruction;
import by.pranovich.testing.bytecode.Program;
import by.pranovich.testing.compiler.Compiler;
import by.pranovich.testing.runtime.DrawingCommand;
import by.pranovich.testing.runtime.VirtualMachine;

import java.io.OutputStream;
import java.io.PrintStream;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

/** Host adapter only: formulas, iteration, palette and pixel coordinates live in mandelbrot.lang. */
public final class Mandelbrot {
    private static final String PARAMETERS_END = "// @mandelbrot-parameters-end";
    private static final int MAX_BATCH_PIXELS = 1024;
    private static Program program;
    private static Map<String, Object> defaults;
    private static int entryPoint;
    private static final PrintStream SILENT = new PrintStream(OutputStream.nullOutputStream());

    private Mandelbrot() { }

    /** Each worker compiles its own copy once; later bands reuse the bytecode. */
    public static void install(String source) {
        if (source == null || source.length() > RunService.MAX_SOURCE_BYTES) {
            throw new IllegalArgumentException("Некорректная программа Мандельброта");
        }
        int boundary = source.indexOf(PARAMETERS_END);
        if (boundary < 0) throw new IllegalArgumentException("Нет границы параметров Мандельброта");
        Program header = compile(source.substring(0, boundary));
        Program compiled = compile(source);
        VirtualMachine vm = new VirtualMachine(SILENT);
        vm.run(header);
        defaults = vm.globalVariables();
        entryPoint = header.instructions().size() - 1; // Skip defaults; preserve absolute jumps.
        program = compiled;
    }

    private static Program compile(String source) {
        Compiler compiler = new Compiler(source);
        if (!compiler.compile()) {
            throw new IllegalArgumentException("Мандельброт: " + compiler.getSyntaxError().getMessage()
                    + " (строка " + compiler.getSyntaxError().getLineNumber() + ")");
        }
        return compiler.getProgram();
    }

    public static String gpuFunctions() {
        if (program == null) throw new IllegalStateException("Программа Мандельброта не загружена");
        return "{\"sample\":" + functionJson("sample") + ",\"palette\":" + functionJson("palette") + "}";
    }

    private static String functionJson(String name) {
        int entry = program.functionEntry(name);
        if (entry < 1) throw new IllegalStateException("Мандельброт: отсутствует функция " + name);
        List<Instruction> instructions = program.instructions();
        int end = (Integer) instructions.get(entry - 1).operand();
        RunService.Joiner code = new RunService.Joiner("[", "]");
        for (int index = entry; index < end; index++) {
            Instruction instruction = instructions.get(index);
            Object operand = instruction.operand();
            String value = switch (instruction.opcode()) {
                case JMP, JZ -> Integer.toString((Integer) operand - entry);
                default -> operandJson(operand);
            };
            code.add("[" + RunService.quote(instruction.opcode().name()) + "," + value + "]");
        }
        return code.toString();
    }

    private static String operandJson(Object value) {
        return switch (value) {
            case null -> "null";
            case String text -> RunService.quote(text);
            case Double number when Double.isFinite(number) -> number.toString();
            case FunctionCall call -> "[" + RunService.quote(call.name()) + "," + call.argumentCount() + "]";
            case List<?> items -> {
                RunService.Joiner array = new RunService.Joiner("[", "]");
                for (Object item : items) array.add(operandJson(item));
                yield array.toString();
            }
            default -> throw new IllegalArgumentException("Операнд не поддерживается в шейдере Мандельброта: " + value);
        };
    }

    private record Execution(VirtualMachine vm, long instructions) { }

    private static Execution execute(int mode, Map<String, Object> parameters, Consumer<DrawingCommand> sink) {
        if (program == null) throw new IllegalStateException("Программа Мандельброта не загружена");
        Map<String, Object> globals = new HashMap<>(defaults);
        globals.putAll(parameters);
        globals.put("mode", (double) mode);
        VirtualMachine vm = new VirtualMachine(SILENT, sink);
        long started = System.currentTimeMillis();
        long[] instructions = { 0 };
        vm.run(program, pc -> {
            if ((instructions[0]++ & 4095) == 0 && System.currentTimeMillis() - started > 30_000) {
                throw new IllegalStateException("Превышено время расчёта полосы (30 с)");
            }
        }, globals, entryPoint);
        return new Execution(vm, instructions[0]);
    }

    public static String sampleJson(double re, double im, int limit) {
        validatePoint(re, im);
        validateLimit(limit, 6000);
        Map<String, Object> values = execute(1, Map.of("selectedRe", re, "selectedIm", im,
                "iterationLimit", (double) limit), null).vm().globalVariables();
        return "{\"iterations\":" + ((Double) values.get("resultStep")).intValue()
                + ",\"smooth\":" + values.get("resultSmooth") + "}";
    }

    public static int color(double smooth, boolean escaped) {
        validatePoint(smooth, 0);
        Map<String, Object> values = execute(3, Map.of("colorSmooth", smooth,
                "colorEscaped", escaped ? 1.0 : 0.0), null).vm().globalVariables();
        return ((Double) values.get("resultR")).intValue() << 16
                | ((Double) values.get("resultG")).intValue() << 8
                | ((Double) values.get("resultB")).intValue();
    }

    public static String orbit(double re, double im, int limit) {
        return orbit(re, im, limit, false);
    }

    public static String orbitCompact(double re, double im, int limit) {
        return orbit(re, im, limit, true);
    }

    private static String orbit(double re, double im, int limit, boolean compact) {
        validatePoint(re, im);
        validateLimit(limit, 1000);
        VirtualMachine vm = execute(2, Map.of("selectedRe", re, "selectedIm", im,
                "orbitLimit", (double) limit), null).vm();
        Map<String, Object> values = vm.globalVariables();
        Object[] real = vm.globalArrays().get("orbitRe"), imaginary = vm.globalArrays().get("orbitIm");
        int count = ((Double) values.get("orbitCount")).intValue();
        int period = ((Double) values.get("orbitPeriod")).intValue();
        int start = ((Double) values.get("orbitCycleIndex")).intValue();
        int length = count;
        if (period > 0) length = compact ? start + period + 1 : limit;
        StringBuilder result = new StringBuilder("{\"points\":[");
        for (int i = 0; i < length; i++) {
            if (i > 0) result.append(',');
            int point = i < count ? i : start + (i - start) % period;
            result.append("{\"re\":").append(real[point]).append(",\"im\":").append(imaginary[point]).append('}');
        }
        result.append("],\"escaped\":").append((Double) values.get("orbitEscaped") != 0);
        if (compact && period > 0) {
            result.append(",\"cycle\":{\"startStep\":").append(start + 1)
                    .append(",\"period\":").append(period).append(",\"detectedAt\":").append(count).append('}');
        }
        return result.append('}').toString();
    }

    public static String renderBand(double left, double right, double bottom, double top,
                                    int width, int height, int fromRow, int toRow, int limit) {
        if (width < 1 || width > 4096 || height < 1 || height > 4096
                || fromRow < 0 || toRow < fromRow || toRow > height || toRow - fromRow > 64) {
            throw new IllegalArgumentException("Некорректный размер полосы фрактала");
        }
        return renderPixels(left, right, bottom, top, width, height, width * fromRow, width * toRow, limit).base64();
    }

    public static String renderPixelBatch(double left, double right, double bottom, double top,
                                          int width, int height, int fromPixel, int toPixel, int limit) {
        if (width < 1 || width > 4096 || height < 1 || height > 4096 || fromPixel < 0
                || toPixel <= fromPixel || toPixel > width * height || toPixel - fromPixel > MAX_BATCH_PIXELS) {
            throw new IllegalArgumentException("Некорректный диапазон пикселей фрактала");
        }
        Raster batch = renderPixels(left, right, bottom, top, width, height, fromPixel, toPixel, limit);
        return "{\"pixels\":\"" + batch.base64() + "\",\"instructions\":" + batch.instructions() + "}";
    }

    private record Raster(String base64, long instructions) { }

    private static Raster renderPixels(double left, double right, double bottom, double top,
                                       int width, int height, int fromPixel, int toPixel, int limit) {
        validatePoint(left, bottom);
        validatePoint(right, top);
        if (!(right > left) || !(top > bottom)) throw new IllegalArgumentException("Некорректная область фрактала");
        validateLimit(limit, 6000);
        if (fromPixel == toPixel) return new Raster("", 0);
        byte[] pixels = new byte[(toPixel - fromPixel) * 4];
        int[] count = { 0 };
        Map<String, Object> parameters = new HashMap<>();
        parameters.put("viewLeft", left); parameters.put("viewRight", right);
        parameters.put("viewBottom", bottom); parameters.put("viewTop", top);
        parameters.put("imageWidth", (double) width); parameters.put("imageHeight", (double) height);
        parameters.put("fromRow", (double) (fromPixel / width));
        parameters.put("toRow", (double) ((toPixel - 1) / width + 1));
        parameters.put("fromColumn", (double) (fromPixel % width));
        parameters.put("toColumn", (double) ((toPixel - 1) % width + 1));
        parameters.put("iterationLimit", (double) limit);
        Execution run = execute(0, parameters, command -> {
            if (command.name().equals("canvas")) return;
            if (!command.name().equals("pixel")) throw new IllegalStateException("Ожидалась команда pixel");
            var a = command.arguments();
            int x = a.get(0).intValue(), y = a.get(1).intValue();
            int index = y * width + x;
            if (x >= width || index < fromPixel || index >= toPixel) {
                throw new IllegalStateException("Пиксель вне области потока");
            }
            int offset = (index - fromPixel) * 4;
            if (pixels[offset + 3] != 0) throw new IllegalStateException("Повторный пиксель");
            pixels[offset] = a.get(2).byteValue();
            pixels[offset + 1] = a.get(3).byteValue();
            pixels[offset + 2] = a.get(4).byteValue();
            pixels[offset + 3] = (byte) 255;
            count[0]++;
        });
        if (count[0] != toPixel - fromPixel) throw new IllegalStateException("Диапазон рассчитан не полностью");
        return new Raster(Base64.getEncoder().encodeToString(pixels), run.instructions());
    }

    private static void validatePoint(double re, double im) {
        if (!Double.isFinite(re) || !Double.isFinite(im)) throw new IllegalArgumentException("C должна быть конечной");
    }

    private static void validateLimit(int limit, int maximum) {
        if (limit < 1 || limit > maximum) throw new IllegalArgumentException("Некорректное число итераций");
    }
}
