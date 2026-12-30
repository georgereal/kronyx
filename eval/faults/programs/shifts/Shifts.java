package rota;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.stream.Collectors;

public class Shifts {
    enum Kind { DAY, NIGHT }

    static class Shift {
        final String who;
        final int start;
        final int end;
        final Kind kind;

        Shift(String who, int start, int end) {
            this.who = who;
            this.start = start;
            this.end = end;
            this.kind = start >= 20 * 60 ? Kind.NIGHT : Kind.DAY;
        }

        int minutes() {
            return end > start ? end - start : end + 24 * 60 - start;
        }
    }

    public static void main(String[] args) throws Exception {
        boolean csv = args.length > 1 && args[1].equals("--csv");
        List<Shift> shifts = load(Path.of(args[0]));
        Map<String, Integer> minutes = shifts.stream()
            .collect(Collectors.toMap(s -> s.who, Shift::minutes, Integer::sum, TreeMap::new));
        List<String> names = new ArrayList<>(minutes.keySet());
        names.sort(Comparator.comparing((String n) -> minutes.get(n)).reversed().thenComparing(n -> n));
        StringBuilder out = new StringBuilder();
        for (String name : names) {
            out.append(row(name, minutes.get(name), csv)).append("\n");
        }
        long nights = shifts.stream().filter(s -> s.kind == Kind.NIGHT).count();
        double average = minutes.values().stream().mapToInt(Integer::intValue).average().orElse(0);
        out.append(csv ? "nights," + nights : "Nights: " + nights).append("\n");
        out.append(String.format("Average: %.1f h", average / 60)).append("\n");
        System.out.print(out);
    }

    static List<Shift> load(Path file) throws Exception {
        List<Shift> found = new ArrayList<>();
        String who = null;
        for (String raw : Files.readAllLines(file)) {
            String line = raw.trim();
            if (line.startsWith("[") && line.endsWith("]")) {
                who = line.substring(1, line.length() - 1);
            } else if (line.contains("-")) {
                String[] ends = line.split("-");
                found.add(new Shift(who, clock(ends[0]), clock(ends[1])));
            }
        }
        return found;
    }

    static int clock(String text) {
        String[] parts = text.trim().split(":");
        return Integer.parseInt(parts[0]) * 60 + Integer.parseInt(parts[1]);
    }

    static String row(String name, int minutes, boolean csv) {
        String time = String.format("%d:%02d", minutes / 60, minutes % 60);
        if (csv) {
            return name + "," + time;
        }
        return String.format("%-8s%s", name, time);
    }
}
