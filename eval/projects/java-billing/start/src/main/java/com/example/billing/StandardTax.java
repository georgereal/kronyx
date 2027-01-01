package com.example.billing;

public class StandardTax implements TaxRule {
    @Override
    public long tax(long net) {
        return Math.round(net * 0.19);
    }
}
