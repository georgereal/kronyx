package com.example.billing;

import java.time.LocalDate;
import java.util.List;

public class Invoice {
    private final int number;
    private final Customer customer;
    private final LocalDate date;
    private final List<LineItem> lines;
    private final String currency;

    public Invoice(int number, Customer customer, LocalDate date, List<LineItem> lines) {
        this(number, customer, date, lines, "EUR");
    }

    public Invoice(int number, Customer customer, LocalDate date, List<LineItem> lines, String currency) {
        this.number = number;
        this.customer = customer;
        this.date = date;
        this.lines = List.copyOf(lines);
        this.currency = currency;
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
        return TaxRules.of(customer, lines).tax(net(), date);
    }

    public String currency() {
        return currency;
    }

    public Money total() {
        return new Money(net() + tax(), currency);
    }
}
