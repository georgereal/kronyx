package com.example.billing;

import java.util.List;

public class CustomerStatement {
    private final Ledger ledger;

    public CustomerStatement(Ledger ledger) {
        this.ledger = ledger;
    }

    public String render(Customer customer) {
        List<Invoice> invoices = ledger.of(customer);
        StringBuilder out = new StringBuilder(customer.name() + "\n");
        for (Invoice i : invoices) {
            out.append(i.date()).append("  ").append(i.number()).append("  net ").append(Cents.format(i.net()))
                    .append(", tax ").append(Cents.format(i.tax())).append('\n');
        }
        out.append("Open: ").append(Cents.format(Totals.sum(invoices))).append('\n');
        return out.toString();
    }
}
