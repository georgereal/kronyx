package com.example.planner;

import java.util.ArrayList;
import java.util.List;

/** Reads a plan from the lines of its file. */
public final class PlanReader {
    private PlanReader() {
    }

    public static Plan read(List<String> lines) {
        List<Step> steps = new ArrayList<>();
        for (String line : lines) {
            if (line.isBlank()) continue;
            String[] words = line.trim().split("\\s+");
            if (words.length < 2) throw new PlanException("a step needs its minutes: " + line);
            List<String> after = List.of();
            String using = null;
            for (int i = 2; i + 1 < words.length; i += 2) {
                if (words[i].equals("after")) after = List.of(words[i + 1].split(","));
                if (words[i].equals("using")) using = words[i + 1];
            }
            steps.add(new Step(words[0], minutes(words[1]), after, using));
        }
        return new Plan(steps);
    }

    private static int minutes(String word) {
        try {
            return Integer.parseInt(word);
        } catch (NumberFormatException e) {
            throw new PlanException("these are no minutes: " + word);
        }
    }
}
