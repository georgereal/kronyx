package conf;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Map;
import java.util.TreeMap;
import java.util.stream.Collectors;

public class Settings {
    private final Map<String, Map<String, String>> sections = new TreeMap<>();
    private int unknown;

    public static void main(String[] args) throws IOException {
        if (args.length < 1) {
            System.err.println("usage: Settings <file> [section.key]");
            System.exit(2);
        }
        Settings settings = new Settings();
        settings.load(Path.of(args[0]));
        if (args.length > 1) {
            String value = settings.lookup(args[1]);
            if (value == null) {
                System.err.println("No setting " + args[1]);
                System.exit(3);
            }
            System.out.println(value);
            return;
        }
        settings.print();
    }

    void load(Path file) throws IOException {
        String section = "main";
        int number = 0;
        for (String raw : Files.readAllLines(file)) {
            number++;
            String line = withoutComment(raw).strip();
            if (line.isEmpty()) {
                continue;
            }
            if (line.startsWith("[") && line.endsWith("]")) {
                section = line.substring(1, line.length() - 1);
                continue;
            }
            int eq = line.indexOf('=');
            if (eq < 0) {
                System.err.println(file + ":" + number + " is not a setting: " + line);
                unknown++;
                continue;
            }
            String key = line.substring(0, eq).strip();
            String value = line.substring(eq + 1).strip();
            sections.computeIfAbsent(section, s -> new TreeMap<>()).put(key, value);
        }
    }

    private static String withoutComment(String line) {
        int at = line.indexOf('#');
        return at < 0 ? line : line.substring(0, at);
    }

    String lookup(String name) {
        int dot = name.lastIndexOf('.');
        String section = dot < 0 ? "main" : name.substring(0, dot);
        String key = name.substring(dot + 1);
        Map<String, String> values = sections.get(section);
        if (values == null || !values.containsKey(key)) {
            return null;
        }
        return expand(values.get(key), new ArrayDeque<>());
    }

    private String expand(String text, Deque<String> open) {
        StringBuilder out = new StringBuilder();
        int from = 0;
        while (true) {
            int start = text.indexOf("${", from);
            if (start < 0) {
                return out.append(text.substring(from)).toString();
            }
            int end = text.indexOf('}', start);
            String name = text.substring(start + 2, end);
            out.append(text, from, start);
            if (open.contains(name)) {
                out.append("<loop>");
            } else {
                open.push(name);
                out.append(expand(raw(name), open));
                open.pop();
            }
            from = end + 1;
        }
    }

    private String raw(String name) {
        int dot = name.lastIndexOf('.');
        Map<String, String> values = sections.getOrDefault(dot < 0 ? "main" : name.substring(0, dot), Map.of());
        return values.getOrDefault(name.substring(dot + 1), "?");
    }

    void print() {
        sections.forEach((section, values) -> {
            String body = values.keySet().stream()
                    .map(key -> key + "=" + lookup(section + "." + key))
                    .collect(Collectors.joining("; "));
            System.out.println("[" + section + "] " + body);
        });
        int count = sections.values().stream().mapToInt(Map::size).sum();
        System.out.println(count + " settings, " + unknown + " unknown");
    }
}
