package com.example.alerts;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class AlertEngineTest {
    @Test
    void builtInRules() {
        AlertEngine engine = new AlertEngine(Rules.builtIn());
        assertEquals(List.of("WARN cpu=97.0 above 90.0"), engine.check(Map.of("cpu", 97.0)));
        assertEquals(List.of(), engine.check(Map.of("cpu", 90.0)));
    }
}
