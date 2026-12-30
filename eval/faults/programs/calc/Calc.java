package calc;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;

public class Calc {
    public static void main(String[] args) {
        String text = String.join(" ", args);
        List<String> tokens = tokens(text);
        Deque<Double> values = new ArrayDeque<>();
        Deque<String> ops = new ArrayDeque<>();
        for (String t : tokens) {
            if (Character.isDigit(t.charAt(0))) {
                values.push(Double.parseDouble(t));
            } else if (t.equals("(")) {
                ops.push(t);
            } else if (t.equals(")")) {
                while (!ops.peek().equals("(")) {
                    apply(values, ops.pop());
                }
                ops.pop();
            } else {
                while (!ops.isEmpty() && rank(ops.peek()) >= rank(t)) {
                    apply(values, ops.pop());
                }
                ops.push(t);
            }
        }
        while (!ops.isEmpty()) {
            apply(values, ops.pop());
        }
        double result = values.pop();
        System.out.println("= " + show(result));
    }

    static List<String> tokens(String text) {
        List<String> out = new ArrayList<>();
        int i = 0;
        while (i < text.length()) {
            char c = text.charAt(i);
            if (c == ' ') {
                i++;
            } else if (Character.isDigit(c)) {
                int from = i;
                while (i < text.length() && (Character.isDigit(text.charAt(i)) || text.charAt(i) == '.')) {
                    i++;
                }
                out.add(text.substring(from, i));
            } else {
                out.add(String.valueOf(c));
                i++;
            }
        }
        return out;
    }

    static int rank(String op) {
        return switch (op) {
            case "+", "-" -> 1;
            case "*", "/" -> 2;
            default -> 0;
        };
    }

    static void apply(Deque<Double> values, String op) {
        double b = values.pop();
        double a = values.pop();
        switch (op) {
            case "+" -> values.push(a + b);
            case "-" -> values.push(a - b);
            case "*" -> values.push(a * b);
            case "/" -> {
                if (b == 0) {
                    System.err.println("Cannot divide by zero");
                    System.exit(4);
                }
                values.push(a / b);
            }
            default -> throw new IllegalArgumentException("Unknown operator " + op);
        }
    }

    static String show(double value) {
        if (value == Math.rint(value)) {
            return String.valueOf((long) value);
        }
        return String.format("%.3f", value);
    }
}
