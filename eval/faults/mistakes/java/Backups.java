import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.time.temporal.ChronoUnit;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.IntStream;
import java.util.stream.Stream;

public class Backups {
    enum Kind { DAILY, WEEKLY }
    record Backup(String name, Kind kind, Instant made, long bytes) { }

    static Backup read(Path file) {
        try {
            String first = new String(Files.readAllBytes(file), StandardCharsets.UTF_8).lines().findFirst().orElse("");
            LocalDate day = LocalDate.parse(first.trim(), DateTimeFormatter.ofPattern("dd.MM.yyyy"));
            boolean weekly = Pattern.matches(".*-week\\d+", file.getFileName().toString());
            return new Backup(file.getFileName().toString(), weekly ? Kind.WEEKLY : Kind.DAILY, day.atStartOfDay().toInstant(ZoneOffset.UTC), Files.size(file));
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    static Map<Kind, List<Backup>> byKind(List<Backup> all) {
        Map<Kind, List<Backup>> out = new EnumMap<>(Kind.class);
        out.putAll(all.stream().sorted(Comparator.comparing(Backup::made)).collect(Collectors.groupingBy(Backup::kind, Collectors.mapping(Objects::requireNonNull, Collectors.toList()))));
        return Collections.unmodifiableMap(out);
    }

    static Optional<Backup> oldest(List<Backup> all, Instant now) {
        return all.stream().filter(b -> ChronoUnit.DAYS.between(b.made(), now) > 30).min(Comparator.comparing(Backup::made));
    }

    static long waited(Instant from, Instant to) {
        return TimeUnit.MINUTES.toHours(Duration.between(from, to).toMinutes());
    }

    static void keep(Path from, Path to) throws IOException {
        Files.createDirectories(to.getParent());
        Files.copy(from, to, StandardCopyOption.REPLACE_EXISTING);
    }

    static String bar(int n) {
        return IntStream.range(0, n).mapToObj(i -> i % 5 == 0 ? "|" : ".").collect(Collectors.joining());
    }

    public static void main(String[] args) throws Exception {
        List<String> names = Arrays.asList("a", "b");
        var pool = Executors.newFixedThreadPool(2);
        var sizes = Stream.of("x", "yy").map(s -> CompletableFuture.supplyAsync(s::length, pool)).toList();
        CompletableFuture.allOf(sizes.toArray(new CompletableFuture[0])).join();
        pool.shutdown();
        System.out.println(names + bar(7) + sizes.stream().mapToInt(CompletableFuture::join).sum());
    }
}
