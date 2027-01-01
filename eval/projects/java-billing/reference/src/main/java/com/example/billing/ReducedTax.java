package com.example.billing;

import java.time.LocalDate;

public class ReducedTax implements TaxRule {
    @Override
    public long tax(long net, LocalDate date) {
        return Math.round(net * (TaxRule.lowered(date) ? 0.05 : 0.07));
    }
}
