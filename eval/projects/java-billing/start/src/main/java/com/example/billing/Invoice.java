package com.example.billing;

import java.time.LocalDate;
import java.util.List;

public class Invoice {
    private final int number;
    private final Customer customer;
    private final LocalDate date;
    private final List<LineItem> lines;

    public Invoice(int number, Customer customer, LocalDate date, List<LineItem> lines) {
        this.number = number;
        this.customer = customer;
        this.date = date;
        this.lines = List.copyOf(lines);
    }

    public int number() {
        return number;
    }

    public Customer customer() {
        return customer;
    }

    public LocalDate date() {
        return date;
    }

    public long net() {
        return lines.stream().mapToLong(LineItem::net).sum();
    }

    public long tax() {
        return TaxRules.of(customer, lines).tax(net());
    }

    public long total() {
        return net() + tax();
    }
}
