package com.example.alerts;

import java.io.IOException;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public class Main {
    private static final String RULES = "--rules=";

    public static void main(String[] args) {
        Map<String, Double> readings = new LinkedHashMap<>();
        List<Rule> rules = Rules.builtIn();
        for (String arg : args) {
            if (arg.startsWith(RULES)) {
                try {
                    rules = RuleFile.load(Path.of(arg.substring(RULES.length())));
                } catch (IOException | IllegalArgumentException e) {
                    System.err.println("cannot read the rules: " + e.getMessage());
                    System.exit(2);
                }
                continue;
            }
            int at = arg.indexOf('=');
            if (at < 1) {
                System.err.println("expected metric=value, got " + arg);
                System.exit(1);
            }
            readings.put(arg.substring(0, at), Double.parseDouble(arg.substring(at + 1)));
        }
        for (String line : new AlertEngine(rules).check(readings)) System.out.println(line);
    }
}
