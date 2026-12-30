package logs;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class LogLevels {
    private static final Pattern LINE = Pattern.compile("^(\\S+)\\s+(\\w+)\\s+(.*)$");

    public static void main(String[] args) throws Exception {
        String only = null;
        String file = null;
        for (int i = 0; i < args.length; i++) {
            if (args[i].equals("--level")) {
                only = args[++i].toUpperCase();
            } else {
                file = args[i];
            }
        }
        if (file == null || !Files.exists(Path.of(file))) {
            System.err.println("No such log: " + file);
            System.exit(3);
        }
        List<String> lines = Files.readAllLines(Path.of(file));
        Map<String, Integer> counts = new TreeMap<>();
        String slowest = "";
        double slowestMs = -1;
        for (String line : lines) {
            Matcher m = LINE.matcher(line);
            if (!m.matches()) {
                continue;
            }
            String level = m.group(2).toUpperCase();
            if (only != null && !only.equals(level)) {
                continue;
            }
            counts.merge(level, 1, Integer::sum);
            double ms = millis(m.group(3));
            if (ms > slowestMs) {
                slowestMs = ms;
                slowest = m.group(3);
            }
        }
        for (Map.Entry<String, Integer> e : counts.entrySet()) {
            System.out.printf("%s=%d%n", e.getKey(), e.getValue());
        }
        int sum = 0;
        for (int n : counts.values()) {
            sum += n;
        }
        System.out.println("lines: " + sum);
        System.out.println("slowest: " + slowest);
    }

    static double millis(String message) {
        int at = message.indexOf("took ");
        if (at < 0) {
            return 0;
        }
        String text = message.substring(at + 5);
        if (text.endsWith("ms")) {
            return Double.parseDouble(text.substring(0, text.length() - 2));
        }
        return Double.parseDouble(text.substring(0, text.length() - 1)) * 1000;
    }
}
