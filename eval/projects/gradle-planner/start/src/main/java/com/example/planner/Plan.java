package com.example.planner;

import java.util.List;

public class Plan {
    private final List<Step> steps;

    public Plan(List<Step> steps) {
        this.steps = List.copyOf(steps);
    }

    public List<Step> steps() {
        return steps;
    }

    /** The minutes of all steps, one after the other. */
    public int total() {
        return steps.stream().mapToInt(Step::minutes).sum();
    }
}
