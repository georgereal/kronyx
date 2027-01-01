package com.example.planner;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class Main {
    private static final String WORKERS = "--workers=";

    private Main() {
    }

    public static void main(String[] args) {
        try {
            run(args);
        } catch (IOException e) {
            stop("cannot read the plan: " + e.getMessage());
        } catch (PlanException | IllegalArgumentException e) {
            stop(e.getMessage());
        }
    }

    private static void stop(String message) {
        System.err.println(message);
        System.exit(2);
    }

    private static void run(String[] args) throws IOException {
        String file = null;
        Integer workers = null;
        for (String arg : args) {
            if (arg.startsWith(WORKERS)) workers = Integer.valueOf(arg.substring(WORKERS.length()));
            else if (arg.startsWith("--")) throw new IllegalArgumentException("unknown option " + arg);
            else file = arg;
        }
        if (file == null) throw new IllegalArgumentException("a plan file is needed");
        Plan plan = PlanReader.read(Files.readAllLines(Path.of(file)));
        if (workers == null) {
            oneAfterTheOther(plan);
            return;
        }
        Schedule schedule = Schedule.of(plan, workers);
        for (Slot slot : schedule.slots()) System.out.println(slot.start() + "-" + slot.end() + " " + slot.worker() + " " + slot.step());
        System.out.println("total " + schedule.total());
    }

    private static void oneAfterTheOther(Plan plan) {
        int start = 0;
        for (Step step : plan.steps()) {
            System.out.println(start + "-" + (start + step.minutes()) + " " + step.name());
            start += step.minutes();
        }
        System.out.println("total " + plan.total());
    }
}
