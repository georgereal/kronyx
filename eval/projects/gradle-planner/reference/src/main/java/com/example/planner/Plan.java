package com.example.planner;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

public class Plan {
    private final List<Step> steps;
    private final Map<String, Step> byName = new LinkedHashMap<>();
    private final Map<String, List<Step>> waiting = new LinkedHashMap<>();
    private final Map<String, Integer> toTheEnd = new LinkedHashMap<>();

    public Plan(List<Step> steps) {
        this.steps = List.copyOf(steps);
        for (Step step : steps) {
            if (byName.put(step.name(), step) != null) throw new PlanException("the step " + step.name() + " is there twice");
            waiting.put(step.name(), new ArrayList<>());
        }
        for (Step step : steps) {
            for (String before : step.after()) {
                if (!byName.containsKey(before)) throw new PlanException(step.name() + " waits for " + before + ", which is no step");
                waiting.get(before).add(step);
            }
        }
        Set<String> done = new HashSet<>();
        for (Step step : steps) findLoop(step, new ArrayList<>(), done);
    }

    private void findLoop(Step step, List<String> way, Set<String> done) {
        int at = way.indexOf(step.name());
        if (at >= 0) {
            List<String> loop = new ArrayList<>(way.subList(at, way.size()));
            Collections.rotate(loop, -loop.indexOf(Collections.min(loop)));
            throw new PlanException(String.join(" -> ", loop) + " -> " + loop.get(0));
        }
        if (done.contains(step.name())) return;
        way.add(step.name());
        for (String before : step.after()) findLoop(byName.get(before), way, done);
        way.remove(way.size() - 1);
        done.add(step.name());
    }

    public List<Step> steps() {
        return steps;
    }

    /** The minutes of all steps, one after the other. */
    public int total() {
        return steps.stream().mapToInt(Step::minutes).sum();
    }

    /** The minutes of a step and of the longest chain that waits for it. */
    int toTheEnd(Step step) {
        Integer known = toTheEnd.get(step.name());
        if (known == null) {
            known = step.minutes() + waiting.get(step.name()).stream().mapToInt(this::toTheEnd).max().orElse(0);
            toTheEnd.put(step.name(), known);
        }
        return known;
    }

    /** The names of the chain that takes the most minutes. */
    public List<String> longestChain() {
        List<String> chain = new ArrayList<>();
        List<Step> next = steps;
        while (!next.isEmpty()) {
            Step step = next.stream().min(Comparator.comparingInt(this::toTheEnd).reversed().thenComparing(Step::name)).orElseThrow();
            chain.add(step.name());
            next = waiting.get(step.name());
        }
        return chain;
    }
}
