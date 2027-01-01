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
            List<String> after = words.length > 3 && words[2].equals("after") ? List.of(words[3].split(",")) : List.of();
            steps.add(new Step(words[0], Integer.parseInt(words[1]), after));
        }
        return new Plan(steps);
    }
}
