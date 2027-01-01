package com.example.billing;

import java.time.YearMonth;
import java.util.ArrayList;
import java.util.List;

public class Ledger {
    private final List<Invoice> invoices = new ArrayList<>();

    public void add(Invoice invoice) {
        invoices.add(invoice);
    }

    public List<Invoice> in(YearMonth month) {
        return invoices.stream().filter(i -> YearMonth.from(i.date()).equals(month)).toList();
    }

    public List<Invoice> of(Customer customer) {
        return invoices.stream().filter(i -> i.customer().equals(customer)).toList();
    }
}
