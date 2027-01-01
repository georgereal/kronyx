package com.example.titles;

public final class Titles {
    private Titles() {
    }

    /** At most `max` characters, the last one an ellipsis when something was left out. */
    public static String shorten(String title, int max) {
        if (title.length() <= max) return title;
        return title.substring(0, max - 1).stripTrailing() + "…";
    }
}
