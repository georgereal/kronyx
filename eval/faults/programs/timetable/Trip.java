package bus;

import java.time.Duration;
import java.time.LocalTime;

public record Trip(String line, String from, String to, LocalTime leaves, LocalTime arrives) {
    public Duration length() {
        Duration d = Duration.between(leaves, arrives);
        return d.isNegative() ? d.plusHours(24) : d;
    }

    public boolean serves(String stop) {
        return from.equalsIgnoreCase(stop) || to.equalsIgnoreCase(stop);
    }
}
