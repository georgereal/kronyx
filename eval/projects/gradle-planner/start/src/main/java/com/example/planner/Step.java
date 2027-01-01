package com.example.planner;

import java.util.List;

/** One step of a job, and the steps that have to end before it. */
public record Step(String name, int minutes, List<String> after) {
}
