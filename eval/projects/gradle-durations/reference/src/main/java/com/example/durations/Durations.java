package com.example.durations;

public final class Durations {
    private static final long MINUTE = 60;
    private static final long HOUR = 60 * MINUTE;

    private Durations() {
    }

    /** For example `42s`, `1m 15s` or `1h 6m 40s`. */
    public static String format(long seconds) {
        if (seconds < 0) return "-" + format(-seconds);
        if (seconds >= HOUR) return seconds / HOUR + "h " + (seconds % HOUR) / MINUTE + "m " + seconds % MINUTE + "s";
        if (seconds >= MINUTE) return seconds / MINUTE + "m " + seconds % MINUTE + "s";
        return seconds + "s";
    }
}
