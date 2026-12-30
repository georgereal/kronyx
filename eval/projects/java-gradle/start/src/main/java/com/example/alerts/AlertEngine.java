package com.example.alerts;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

public class AlertEngine {
    private final List<Rule> rules;

    public AlertEngine(List<Rule> rules) {
        this.rules = List.copyOf(rules);
    }

    /** One line per rule that applies, in the order of the readings. */
    public List<String> check(Map<String, Double> readings) {
        List<String> out = new ArrayList<>();
        readings.forEach((name, value) -> {
            for (Rule rule : rules) {
                if (rule.applies(name, value)) {
                    out.add(String.format(Locale.ROOT, "%s %s=%.1f %s %.1f", rule.level(), name, value, rule.direction().name().toLowerCase(Locale.ROOT), rule.limit()));
                }
            }
        });
        return out;
    }
}
