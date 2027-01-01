package com.example.titles;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class TitlesTest {
    @Test
    void shortensALongTitle() {
        assertEquals("A long…", Titles.shorten("A long title", 8));
        assertEquals("Short", Titles.shorten("Short", 8));
    }
}
