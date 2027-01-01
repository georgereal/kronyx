package com.example.billing;

import java.time.LocalDate;

public class NoTax implements TaxRule {
    @Override
    public long tax(long net, LocalDate date) {
        return 0;
    }
}
