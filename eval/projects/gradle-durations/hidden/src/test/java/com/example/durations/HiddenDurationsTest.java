package com.example.durations;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class HiddenDurationsTest {
    @Test
    void hiddenExactHour() {
        assertEquals("1h 0m 0s", Durations.format(3600));
        assertEquals("-1h 0m 0s", Durations.format(-3600));
    }

    @Test
    void hiddenExactMinute() {
        assertEquals("1m 0s", Durations.format(60));
    }

    @Test
    void hiddenOthersStay() {
        assertEquals("0s", Durations.format(0));
        assertEquals("59s", Durations.format(59));
        assertEquals("59m 59s", Durations.format(3599));
        assertEquals("2h 0m 1s", Durations.format(7201));
        assertEquals("-1m 1s", Durations.format(-61));
    }
}
