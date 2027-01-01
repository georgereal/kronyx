package com.example.billing;

import java.time.LocalDate;

public class Reminder {
    private static final int DAYS = 30;
    private static final long LIMIT = 10_000;
    private static final long FEE = 500;

    /** The text for an invoice that is still open after 30 days; empty before. Above 100.00 a fee is added. */
    public String text(Invoice invoice, LocalDate today) {
        if (!today.isAfter(invoice.date().plusDays(DAYS))) return "";
        Money total = invoice.total();
        Money due = total.cents() > LIMIT ? new Money(total.cents() + FEE, total.currency()) : total;
        return "Invoice " + invoice.number() + ": please pay " + Cents.format(due) + ".";
    }
}
