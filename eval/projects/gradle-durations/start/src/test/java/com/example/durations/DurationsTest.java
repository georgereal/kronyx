package com.example.durations;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class DurationsTest {
    @Test
    void formatsSecondsMinutesAndHours() {
        assertEquals("42s", Durations.format(42));
        assertEquals("1m 15s", Durations.format(75));
        assertEquals("1h 6m 40s", Durations.format(4000));
    }
}
