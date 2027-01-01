package com.example.planner;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class Main {
    private Main() {
    }

    public static void main(String[] args) throws IOException {
        Plan plan = PlanReader.read(Files.readAllLines(Path.of(args[0])));
        int start = 0;
        for (Step step : plan.steps()) {
            System.out.println(start + "-" + (start + step.minutes()) + " " + step.name());
            start += step.minutes();
        }
        System.out.println("total " + plan.total());
    }
}
