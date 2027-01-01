package com.example.billing;

import java.util.Locale;

public final class Cents {
    private Cents() {
    }

    public static String format(long cents) {
        return String.format(Locale.ROOT, "%d.%02d EUR", cents / 100, cents % 100);
    }
}
