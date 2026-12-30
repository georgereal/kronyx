package sums;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Reads lines such as "area = 3 * (w + 2)" and prints what each comes to. */
public class Calc {
    private final Map<String, Double> known = new HashMap<>();
    private List<String> tokens;
    private int at;

    public static void main(String[] args) throws IOException {
        if (args.length != 1) {
            System.err.println("usage: Calc <file>");
            System.exit(2);
        }
        Calc calc = new Calc();
        int failed = 0;
        int number = 0;
        for (String line : Files.readAllLines(Path.of(args[0]))) {
            number++;
            if (line.isBlank() || line.startsWith("//")) {
                continue;
            }
            try {
                System.out.println(calc.line(line));
            } catch (IllegalArgumentException e) {
                failed++;
                System.err.println("line " + number + ": " + e.getMessage());
            }
        }
        System.out.println(calc.known.size() + " names, " + failed + " failed");
        System.exit(failed == 0 ? 0 : 1);
    }

    String line(String text) {
        int eq = text.indexOf('=');
        String name = eq < 0 ? null : text.substring(0, eq).strip();
        tokens = new Scanner(text.substring(eq + 1)).tokens();
        at = 0;
        double value = sum();
        if (at < tokens.size()) {
            throw new IllegalArgumentException("unexpected " + tokens.get(at));
        }
        if (name != null) {
            known.put(name, value);
        }
        return (name == null ? "" : name + " = ") + show(value);
    }

    private double sum() {
        double left = product();
        while (at < tokens.size() && "+-".contains(tokens.get(at))) {
            String op = tokens.get(at++);
            double right = product();
            left = op.equals("+") ? left + right : left - right;
        }
        return left;
    }

    private double product() {
        double left = power();
        while (at < tokens.size() && "*/%".contains(tokens.get(at))) {
            String op = tokens.get(at++);
            double right = power();
            if (right == 0 && !op.equals("*")) {
                throw new IllegalArgumentException("division by zero");
            }
            left = switch (op) {
                case "*" -> left * right;
                case "/" -> left / right;
                default -> left % right;
            };
        }
        return left;
    }

    private double power() {
        double base = atom();
        if (at < tokens.size() && tokens.get(at).equals("^")) {
            at++;
            return Math.pow(base, power());
        }
        return base;
    }

    private double atom() {
        if (at >= tokens.size()) {
            throw new IllegalArgumentException("something is missing at the end");
        }
        String t = tokens.get(at++);
        if (t.equals("-")) {
            return -atom();
        }
        if (t.equals("(")) {
            double inner = sum();
            if (at >= tokens.size() || !tokens.get(at).equals(")")) {
                throw new IllegalArgumentException("a ) is missing");
            }
            at++;
            return inner;
        }
        if (Character.isDigit(t.charAt(0))) {
            return Double.parseDouble(t);
        }
        Double value = known.get(t);
        if (value == null) {
            throw new IllegalArgumentException("unknown name " + t);
        }
        return value;
    }

    private static String show(double value) {
        return value == Math.rint(value) ? String.valueOf((long) value) : String.format("%.3f", value);
    }
}
