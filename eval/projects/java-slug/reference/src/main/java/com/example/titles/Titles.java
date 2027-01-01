package com.example.titles;

import java.util.Locale;

public final class Titles {
    private Titles() {
    }

    /** At most `max` characters, the last one an ellipsis when something was left out. */
    public static String shorten(String title, int max) {
        if (title.length() <= max) return title;
        return title.substring(0, max - 1).stripTrailing() + "…";
    }

    /** The part of a web address that stands for a title. */
    public static String slug(String title) {
        if (title == null) return "";
        return title.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]+", "-").replaceAll("^-|-$", "");
    }
}
