package com.example.planner;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.List;
import org.junit.jupiter.api.Test;

class PlanReaderTest {
    @Test
    void readsSteps() {
        Plan plan = PlanReader.read(List.of("wash 10", "", "sand 20", "paint 30 after sand,wash"));
        assertEquals(new Step("paint", 30, List.of("sand", "wash")), plan.steps().get(2));
        assertEquals(60, plan.total());
    }
}
