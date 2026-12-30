package build;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public class Depends {
    enum Mark { OPEN, BUSY, DONE }

    static class Job {
        final String name;
        final int minutes;
        final List<String> needs;
        Mark mark = Mark.OPEN;

        Job(String name, int minutes, List<String> needs) {
            this.name = name;
            this.minutes = minutes;
            this.needs = needs;
        }
    }

    static class LoopException extends RuntimeException {
        LoopException(String message) {
            super(message);
        }
    }

    private final Map<String, Job> jobs = new LinkedHashMap<>();
    private final List<Job> order = new ArrayList<>();
    private final Map<String, Integer> ends = new HashMap<>();

    public static void main(String[] args) throws IOException {
        Depends d = new Depends();
        d.read(Path.of(args[0]));
        try {
            for (Job job : d.jobs.values()) {
                d.visit(job, "");
            }
        } catch (LoopException e) {
            System.err.println("Loop: " + e.getMessage());
            System.exit(4);
        }
        d.report();
    }

    private void read(Path path) throws IOException {
        for (String line : Files.readAllLines(path)) {
            if (line.isBlank()) {
                continue;
            }
            String[] halves = line.split(":", 2);
            String[] head = halves[0].trim().split("\\s+");
            List<String> needs = new ArrayList<>();
            for (String need : halves[1].split(",")) {
                if (!need.isBlank()) {
                    needs.add(need.trim());
                }
            }
            jobs.put(head[0], new Job(head[0], Integer.parseInt(head[1]), needs));
        }
    }

    private void visit(Job job, String path) {
        if (job.mark == Mark.DONE) {
            return;
        }
        String here = path.isEmpty() ? job.name : path + " > " + job.name;
        if (job.mark == Mark.BUSY) {
            throw new LoopException(here);
        }
        job.mark = Mark.BUSY;
        int start = 0;
        for (String need : job.needs) {
            Job other = jobs.get(need);
            if (other == null) {
                System.err.println(job.name + " needs unknown " + need);
                continue;
            }
            visit(other, here);
            start = Math.max(start, ends.get(need));
        }
        ends.put(job.name, start + job.minutes);
        job.mark = Mark.DONE;
        order.add(job);
    }

    private void report() {
        int position = 1;
        int work = 0;
        int finish = 0;
        for (Job job : order) {
            int end = ends.get(job.name);
            System.out.println(position++ + ". " + job.name + " " + (end - job.minutes) + "-" + end);
            work += job.minutes;
            finish = Math.max(finish, end);
        }
        System.out.println("Work " + work + ", done after " + finish);
        System.out.printf("At once: %.2f%n", (double) work / finish);
    }
}
