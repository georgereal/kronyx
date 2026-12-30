package com.example.alerts;

import java.util.List;

/** The rules used when no file is given. */
public final class Rules {
    private Rules() {
    }

    public static List<Rule> builtIn() {
        return List.of(
                new Rule("cpu", Rule.Direction.ABOVE, 90, Rule.Level.WARN),
                new Rule("disk", Rule.Direction.BELOW, 5, Rule.Level.PAGE));
    }
}
