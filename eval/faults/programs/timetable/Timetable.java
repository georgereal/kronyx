package bus;

import java.io.IOException;
import java.nio.file.Path;
import java.time.Duration;
import java.time.LocalTime;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.stream.Collectors;

public class Timetable {
    public static void main(String[] args) throws IOException {
        TripFile file = new TripFile();
        List<Trip> trips = file.read(Path.of(args[0]));
        String stop = option(args, "--stop");
        String after = option(args, "--after");
        LocalTime earliest = after == null ? LocalTime.MIN : LocalTime.parse(after);
        List<Trip> chosen = trips.stream()
                .filter(t -> stop == null || t.serves(stop))
                .filter(t -> !t.leaves().isBefore(earliest))
                .sorted(Comparator.comparing(Trip::leaves).thenComparing(Trip::line))
                .collect(Collectors.toList());
        for (Trip t : chosen) {
            System.out.printf("%s %s-%s %s > %s (%s)%n", t.line(), t.leaves(), t.arrives(), t.from(), t.to(), pretty(t.length()));
        }
        Map<String, Long> perLine = chosen.stream()
                .collect(Collectors.groupingBy(Trip::line, TreeMap::new, Collectors.counting()));
        perLine.forEach((line, n) -> System.out.println(line + ": " + n + (n == 1 ? " trip" : " trips")));
        Duration total = chosen.stream().map(Trip::length).reduce(Duration.ZERO, Duration::plus);
        System.out.println("On the road: " + pretty(total));
        for (String problem : file.problems()) {
            System.err.println(problem);
        }
        if (chosen.isEmpty()) {
            System.exit(5);
        }
    }

    private static String option(String[] args, String name) {
        for (int i = 1; i < args.length - 1; i++) {
            if (args[i].equals(name)) {
                return args[i + 1];
            }
        }
        return null;
    }

    private static String pretty(Duration d) {
        long hours = d.toHours();
        int minutes = d.toMinutesPart();
        return hours > 0 ? hours + "h " + minutes + "m" : minutes + "m";
    }
}
