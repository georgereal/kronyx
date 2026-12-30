package com.example.alerts;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class RuleFileTest {
    @TempDir
    Path dir;

    private Path file(String json) throws IOException {
        return Files.writeString(dir.resolve("rules.json"), json);
    }

    private void wrong(String json, String... parts) throws IOException {
        Path file = file(json);
        String said = assertThrows(IllegalArgumentException.class, () -> RuleFile.load(file)).getMessage();
        for (String part : parts) assertTrue(said.contains(part), said);
    }

    @Test
    void loadsRules() throws IOException {
        List<Rule> rules = RuleFile.load(file("{\"rules\":[{\"metric\":\"mem\",\"above\":80.5,\"level\":\"Page\"},{\"metric\":\"disk\",\"below\":10}]}"));
        assertEquals(List.of(new Rule("mem", Rule.Direction.ABOVE, 80.5, Rule.Level.PAGE), new Rule("disk", Rule.Direction.BELOW, 10, Rule.Level.WARN)), rules);
    }

    @Test
    void levelMustBeKnown() throws IOException {
        wrong("{\"rules\":[{\"metric\":\"a\",\"above\":1},{\"metric\":\"b\",\"above\":1,\"level\":\"loud\"}]}", "rule 2", "level");
    }

    @Test
    void metricIsNeeded() throws IOException {
        wrong("{\"rules\":[{\"above\":1}]}", "rule 1", "metric");
        wrong("{\"rules\":[{\"metric\":\" \",\"above\":1}]}", "rule 1", "metric");
    }

    @Test
    void exactlyOneSide() throws IOException {
        wrong("{\"rules\":[{\"metric\":\"a\"}]}", "rule 1");
        wrong("{\"rules\":[{\"metric\":\"a\",\"above\":1,\"below\":2}]}", "rule 1");
    }

    @Test
    void theLimitIsANumber() throws IOException {
        wrong("{\"rules\":[{\"metric\":\"a\",\"above\":\"lots\"}]}", "rule 1", "above");
    }
}
