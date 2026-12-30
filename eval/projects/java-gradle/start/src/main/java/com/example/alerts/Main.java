package com.example.alerts;

import java.util.LinkedHashMap;
import java.util.Map;

public class Main {
    public static void main(String[] args) {
        Map<String, Double> readings = new LinkedHashMap<>();
        for (String arg : args) {
            int at = arg.indexOf('=');
            if (at < 1) {
                System.err.println("expected metric=value, got " + arg);
                System.exit(1);
            }
            readings.put(arg.substring(0, at), Double.parseDouble(arg.substring(at + 1)));
        }
        for (String line : new AlertEngine(Rules.builtIn()).check(readings)) System.out.println(line);
    }
}
