package bus;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalTime;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

public class TripFile {
    private final List<String> problems = new ArrayList<>();

    public List<Trip> read(Path path) throws IOException {
        List<Trip> trips = new ArrayList<>();
        try (BufferedReader in = Files.newBufferedReader(path)) {
            String line;
            int number = 0;
            while ((line = in.readLine()) != null) {
                number++;
                toTrip(line, number).ifPresent(trips::add);
            }
        }
        return trips;
    }

    private Optional<Trip> toTrip(String line, int number) {
        String[] f = line.split("\\|");
        if (f.length != 5) {
            problems.add("line " + number + ": " + f.length + " fields");
            return Optional.empty();
        }
        try {
            return Optional.of(new Trip(f[0].trim(), f[1].trim(), f[2].trim(), LocalTime.parse(f[3].trim()), LocalTime.parse(f[4].trim())));
        } catch (DateTimeParseException e) {
            problems.add("line " + number + ": bad time " + e.getParsedString());
            return Optional.empty();
        }
    }

    public List<String> problems() {
        return problems;
    }
}
