package com.example.billing;

import java.util.List;

public final class Totals {
    private Totals() {
    }

    public static long sum(List<Invoice> invoices) {
        return invoices.stream().mapToLong(Invoice::total).sum();
    }
}
