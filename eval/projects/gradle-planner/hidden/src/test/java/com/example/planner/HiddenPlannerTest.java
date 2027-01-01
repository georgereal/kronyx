package com.example.planner;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class HiddenPlannerTest {
    @TempDir
    Path folder;

    private static Plan plan(String... lines) {
        return PlanReader.read(List.of(lines));
    }

    private static List<String> slots(int workers, String... lines) {
        return Schedule.of(plan(lines), workers).slots().stream().map(s -> s.step() + s.worker() + ":" + s.start() + "-" + s.end()).toList();
    }

    private record Ran(int exit, String out, String err) {
    }

    private Ran main(String lines, String... options) throws Exception {
        Path file = folder.resolve("job.txt");
        if (lines != null) Files.writeString(file, lines);
        List<String> command = new ArrayList<>(List.of(Path.of(System.getProperty("java.home"), "bin", "java").toString(), "-cp", System.getProperty("java.class.path"), "com.example.planner.Main"));
        command.add(file.toString());
        command.addAll(List.of(options));
        Path err = folder.resolve("err.txt");
        Process p = new ProcessBuilder(command).redirectError(err.toFile()).start();
        String out = new String(p.getInputStream().readAllBytes());
        return new Ran(p.waitFor(), out.replace("\r", ""), Files.readString(err));
    }

    @Test
    void hiddenNamesAreChecked() {
        assertTrue(assertThrows(PlanException.class, () -> plan("wash 1", "sand 1", "wash 2")).getMessage().contains("wash"));
        assertTrue(assertThrows(PlanException.class, () -> plan("wash 1 after dry")).getMessage().contains("dry"));
    }

    @Test
    void hiddenLoopsAreNamed() {
        assertTrue(assertThrows(PlanException.class, () -> plan("free 1", "zinc 1 after free,mast", "mast 1 after bolt", "bolt 1 after zinc", "tail 1 after zinc")).getMessage().contains("bolt -> zinc -> mast -> bolt"));
        assertTrue(assertThrows(PlanException.class, () -> plan("one 1 after one")).getMessage().contains("one -> one"));
        assertEquals(4, plan("a 1", "b 1 after a", "c 1 after a", "d 1 after b,c").steps().size());
    }

    @Test
    void hiddenTheLongestWayGoesFirst() {
        assertEquals(List.of("a1:0-2", "z1:2-12", "m1:12-17"), slots(1, "m 5", "z 10 after a", "a 2"));
        assertEquals(List.of("a1:0-3", "b1:3-6", "c1:6-9"), slots(1, "c 3", "a 3", "b 3"));
    }

    @Test
    void hiddenAStepWaitsForAllBeforeIt() {
        assertEquals(List.of("a1:0-10", "b2:0-4", "d2:4-7", "c1:10-15"), slots(2, "a 10", "b 4", "c 5 after a,b", "d 3 after b"));
    }

    @Test
    void hiddenTheLowestFreeWorkerTakesIt() {
        assertEquals(List.of("a1:0-9", "b2:0-5", "c3:0-5", "d2:5-9"), slots(3, "a 9", "b 5", "c 5", "d 4"));
        assertEquals(List.of("a1:0-1"), slots(5, "a 1"));
        assertThrows(IllegalArgumentException.class, () -> Schedule.of(plan("a 1"), 0));
    }

    @Test
    void hiddenAToolIsUsedOnce() {
        assertEquals("saw", plan("a 1", "b 2 after a using saw").steps().get(1).using());
        assertNull(plan("a 1").steps().get(0).using());
        assertEquals(List.of("a1:0-6", "c2:0-2", "b1:6-11"), slots(2, "a 6 using saw", "b 5 using saw", "c 2"));
        assertEquals(List.of("a1:0-6", "b2:0-5"), slots(2, "a 6 using saw", "b 5 using drill"));
    }

    @Test
    void hiddenAFreeWorkerWaitsForATool() {
        assertEquals(List.of("c1:0-8", "a2:0-6", "b2:6-9", "d1:8-9"), slots(2, "a 6 using saw", "b 3 using saw", "c 8", "d 1 after c"));
    }

    @Test
    void hiddenTheLongestChain() {
        assertEquals(List.of("b", "d", "e"), plan("a 3", "b 5", "c 9", "d 4 after a,b", "e 1 after d").longestChain());
        assertEquals(List.of("a", "x"), plan("b 2", "a 2", "x 2 after a,b", "y 2 after b").longestChain());
    }

    @Test
    void hiddenMainPlansForWorkers() throws Exception {
        assertEquals(new Ran(0, "0-10 1 a\n0-4 2 b\n10-15 1 c\ntotal 15\n", ""), main("a 10\nb 4\nc 5 after a,b\n", "--workers=2"));
    }

    @Test
    void hiddenMainWithoutTheOptionStays() throws Exception {
        assertEquals(new Ran(0, "0-5 c\n5-15 a\ntotal 15\n", ""), main("c 5\na 10\n"));
    }

    @Test
    void hiddenMainNamesWhatIsWrong() throws Exception {
        for (Ran ran : List.of(main("a 1 after a\n"), main("a 1\n", "--workers=0"), main("a 1\n", "--workers=two"))) {
            assertEquals(2, ran.exit());
            assertFalse(ran.err().isBlank());
            assertFalse(ran.err().contains("\tat "), "a message, not a stack trace");
        }
        Files.delete(folder.resolve("job.txt"));
        assertEquals(2, main(null).exit());
    }
}
