package com.example.titles;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class SlugTest {
    @Test
    void keepsLettersAndDigits() {
        assertEquals("ten-tips-for-java-21", Titles.slug("Ten tips, for Java 21"));
    }

    @Test
    void hasNoDashAtTheEnds() {
        assertEquals("why", Titles.slug("  Why?! "));
        assertEquals("", Titles.slug(null));
        assertEquals("", Titles.slug("!!!"));
    }
}
