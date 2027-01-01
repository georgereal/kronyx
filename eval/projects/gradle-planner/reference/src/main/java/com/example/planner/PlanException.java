package com.example.planner;

/** A plan that cannot be carried out. */
public class PlanException extends RuntimeException {
    public PlanException(String message) {
        super(message);
    }
}
