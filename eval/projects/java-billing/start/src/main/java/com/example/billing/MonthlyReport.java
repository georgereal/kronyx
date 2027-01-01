package com.example.billing;

import java.time.YearMonth;
import java.util.List;

public class MonthlyReport {
    private final Ledger ledger;

    public MonthlyReport(Ledger ledger) {
        this.ledger = ledger;
    }

    public String render(YearMonth month) {
        List<Invoice> invoices = ledger.in(month);
        StringBuilder out = new StringBuilder("Invoices of " + month + "\n");
        for (Invoice i : invoices) {
            out.append(i.number()).append("  ").append(i.customer().name()).append("  ").append(Cents.format(i.total())).append('\n');
        }
        out.append("Total ").append(Cents.format(Totals.sum(invoices))).append('\n');
        return out.toString();
    }
}
