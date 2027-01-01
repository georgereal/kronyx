package com.example.durations;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class LimitsTest {
    @Test
    void anExactMinuteAndHour() {
        assertEquals("1m 0s", Durations.format(60));
        assertEquals("1h 0m 0s", Durations.format(3600));
    }
}
