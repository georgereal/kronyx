package com.example.billing;

import java.util.Locale;

public final class Cents {
    private Cents() {
    }

    public static String format(Money money) {
        return String.format(Locale.ROOT, "%d.%02d %s", money.cents() / 100, money.cents() % 100, money.currency());
    }
}
