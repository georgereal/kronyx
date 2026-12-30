package com.example.alerts;

/** Applies when a metric is above, or below, a limit. */
public record Rule(String metric, Direction direction, double limit, Level level) {
    public enum Direction { ABOVE, BELOW }

    public enum Level { WARN, PAGE }

    public boolean applies(String name, double value) {
        if (!metric.equals(name)) return false;
        return direction == Direction.ABOVE ? value > limit : value < limit;
    }
}
