package com.example.planner;

import java.util.List;

/** One step of a job, the steps that have to end before it, and the tool it uses (null for none). */
public record Step(String name, int minutes, List<String> after, String using) {
    public Step(String name, int minutes, List<String> after) {
        this(name, minutes, after, null);
    }
}
