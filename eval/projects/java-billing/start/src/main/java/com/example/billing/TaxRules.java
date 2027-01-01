package com.example.billing;

import java.util.List;

public final class TaxRules {
    private TaxRules() {
    }

    /** Books are taxed at the reduced rate, when an invoice holds nothing else. */
    public static TaxRule of(Customer customer, List<LineItem> lines) {
        if (customer.exempt()) return new NoTax();
        return lines.stream().allMatch(l -> l.sku().startsWith("BOOK")) ? new ReducedTax() : new StandardTax();
    }
}
