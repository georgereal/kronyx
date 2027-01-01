package com.example.planner;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** The steps of a plan, shared out among workers. */
public final class Schedule {
    private final List<Slot> slots = new ArrayList<>();

    private Schedule() {
    }

    public static Schedule of(Plan plan, int workers) {
        if (workers < 1) throw new IllegalArgumentException("at least 1 worker is needed: " + workers);
        Schedule schedule = new Schedule();
        List<Step> open = new ArrayList<>(plan.steps());
        open.sort(Comparator.comparingInt(plan::toTheEnd).reversed().thenComparing(Step::name));
        int[] freeAt = new int[workers];
        Map<String, Integer> ended = new HashMap<>();
        Map<String, Integer> toolFreeAt = new HashMap<>();
        for (int now = 0; !open.isEmpty(); now = schedule.nextEnd(now)) {
            for (int worker = 0; worker < workers; worker++) {
                if (freeAt[worker] > now) continue;
                int time = now;
                Step step = open.stream()
                        .filter(s -> s.after().stream().allMatch(b -> ended.getOrDefault(b, Integer.MAX_VALUE) <= time))
                        .filter(s -> s.using() == null || toolFreeAt.getOrDefault(s.using(), 0) <= time)
                        .findFirst().orElse(null);
                if (step == null) break;
                open.remove(step);
                int end = now + step.minutes();
                schedule.slots.add(new Slot(step.name(), worker + 1, now, end));
                freeAt[worker] = end;
                ended.put(step.name(), end);
                if (step.using() != null) toolFreeAt.put(step.using(), end);
            }
        }
        schedule.slots.sort(Comparator.comparingInt(Slot::start).thenComparingInt(Slot::worker));
        return schedule;
    }

    private int nextEnd(int now) {
        return slots.stream().mapToInt(Slot::end).filter(e -> e > now).min().orElse(now);
    }

    /** By start, then by worker. */
    public List<Slot> slots() {
        return List.copyOf(slots);
    }

    public int total() {
        return slots.stream().mapToInt(Slot::end).max().orElse(0);
    }
}
