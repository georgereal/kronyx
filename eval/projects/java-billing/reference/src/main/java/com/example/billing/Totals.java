package com.example.billing;

import java.util.List;
import java.util.TreeMap;

public final class Totals {
    private Totals() {
    }

    /** One amount per currency, by the currency's code; 0.00 EUR without invoices. */
    public static List<Money> sum(List<Invoice> invoices) {
        TreeMap<String, Long> sums = new TreeMap<>();
        for (Invoice i : invoices) sums.merge(i.total().currency(), i.total().cents(), Long::sum);
        if (sums.isEmpty()) sums.put("EUR", 0L);
        return sums.entrySet().stream().map(e -> new Money(e.getValue(), e.getKey())).toList();
    }
}
