package com.example.billing;

import java.time.LocalDate;

public class StandardTax implements TaxRule {
    @Override
    public long tax(long net, LocalDate date) {
        return Math.round(net * (TaxRule.lowered(date) ? 0.16 : 0.19));
    }
}
