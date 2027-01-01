package com.example.titles;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class HiddenTitlesTest {
    private static String slug(String title) throws Exception {
        return (String) Titles.class.getMethod("slug", String.class).invoke(null, title);
    }

    @Test
    void hiddenLowerCaseAndDigits() throws Exception {
        assertEquals("top-10-cities", slug("Top 10 Cities"));
    }

    @Test
    void hiddenARunIsOneDash() throws Exception {
        assertEquals("salt-pepper", slug("Salt  &  Pepper"));
        assertEquals("snake-case", slug("snake_case"));
    }

    @Test
    void hiddenNoDashAtTheEnds() throws Exception {
        assertEquals("really", slug("--- Really?? ---"));
    }

    @Test
    void hiddenOtherLettersAreNotKept() throws Exception {
        assertEquals("caf-cr-me", slug("Café Crème"));
    }

    @Test
    void hiddenNothingToKeep() throws Exception {
        assertEquals("", slug(null));
        assertEquals("", slug(""));
        assertEquals("", slug(" … "));
    }
}
