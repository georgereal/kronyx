package com.example.planner;

/** When a step runs, and who does it. */
public record Slot(String step, int worker, int start, int end) {
}
