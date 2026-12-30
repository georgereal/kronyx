package visits;

import java.io.IOException;
import java.nio.file.*;
import java.util.*;
import java.util.stream.*;

public class Visits {
    record Visit(String page, String user, int seconds) {}

    static Optional<Visit> parse(String line) {
        String[] f = line.split(";");
        if (f.length != 3) return Optional.empty();
        try {
            return Optional.of(new Visit(f[0].trim(), f[1].trim().toLowerCase(), Integer.parseInt(f[2].trim())));
        } catch (NumberFormatException e) {
            System.err.println("bad line: " + line);
            return Optional.empty();
        }
    }

    static List<Visit> load(Path file) throws IOException {
        try (Stream<String> lines = Files.lines(file)) {
            return lines.filter(l -> !l.isBlank() && !l.startsWith("#"))
                .map(Visits::parse)
                .flatMap(Optional::stream)
                .collect(Collectors.toList());
        }
    }

    static Map<String, Integer> perPage(List<Visit> visits) {
        return visits.stream().collect(Collectors.groupingBy(Visit::page, TreeMap::new, Collectors.summingInt(Visit::seconds)));
    }

    static long users(List<Visit> visits) {
        return visits.stream().map(Visit::user).distinct().count();
    }

    static String clock(int seconds) {
        return seconds >= 60 ? seconds / 60 + "m" + seconds % 60 + "s" : seconds + "s";
    }

    public static void main(String[] args) throws IOException {
        int min = 0, limit = Integer.MAX_VALUE;
        String file = null;
        for (int i = 0; i < args.length; i++)
            if (args[i].equals("--min")) min = Integer.parseInt(args[++i]);
            else if (args[i].equals("--limit")) limit = Integer.parseInt(args[++i]);
            else file = args[i];
        if (file == null) { System.err.println("usage: Visits [--min n] [--limit n] file"); System.exit(2); }
        List<Visit> visits = load(Path.of(file));
        final int least = min;
        perPage(visits).entrySet().stream()
            .filter(e -> e.getValue() >= least)
            .sorted(Map.Entry.<String, Integer>comparingByValue().reversed())
            .limit(limit)
            .forEach(e -> System.out.println(e.getKey() + " " + clock(e.getValue())));
        System.out.println(visits.size() + " visits, " + users(visits) + " users, average " + clock((int) visits.stream().mapToInt(Visit::seconds).average().orElse(0)));
    }
}
