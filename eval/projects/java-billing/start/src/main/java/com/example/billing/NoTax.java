package com.example.billing;

public class NoTax implements TaxRule {
    @Override
    public long tax(long net) {
        return 0;
    }
}
