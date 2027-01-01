package com.example.planner;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ScheduleTest {
    private static Plan plan(String... lines) {
        return PlanReader.read(List.of(lines));
    }

    @Test
    void refusesALoop() {
        assertTrue(assertThrows(PlanException.class, () -> plan("c 1 after b", "b 1 after a", "a 1 after c")).getMessage().contains("a -> c -> b -> a"));
        assertThrows(PlanException.class, () -> plan("a 1", "a 2"));
        assertThrows(PlanException.class, () -> plan("a 1 after z"));
    }

    @Test
    void sharesOutTheSteps() {
        Plan plan = plan("wash 10", "sand 20", "paint 30 after sand,wash", "sweep 5");
        assertEquals(List.of(new Slot("sand", 1, 0, 20), new Slot("wash", 2, 0, 10), new Slot("sweep", 2, 10, 15), new Slot("paint", 1, 20, 50)), Schedule.of(plan, 2).slots());
        assertEquals(List.of("sand", "paint"), plan.longestChain());
        assertThrows(IllegalArgumentException.class, () -> Schedule.of(plan, 0));
    }

    @Test
    void sharesATool() {
        assertEquals(List.of(new Slot("a", 1, 0, 9), new Slot("c", 2, 0, 2), new Slot("b", 1, 9, 14)), Schedule.of(plan("a 9 using saw", "b 5 using saw", "c 2"), 2).slots());
    }

    @Test
    void mainStopsAtAWrongPlan(@TempDir Path folder) throws Exception {
        Path file = Files.writeString(folder.resolve("job.txt"), "a 1 after z\n");
        Process main = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(), "-cp", System.getProperty("java.class.path"), "com.example.planner.Main", file.toString()).start();
        assertTrue(new String(main.getErrorStream().readAllBytes()).contains("z"));
        assertEquals(2, main.waitFor());
    }
}
