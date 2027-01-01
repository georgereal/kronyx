package com.example.billing;

import java.util.List;

public class CsvExport {
    public String export(List<Invoice> invoices) {
        StringBuilder out = new StringBuilder("number,customer,date,net,tax,total,currency\n");
        for (Invoice i : invoices) {
            out.append(i.number()).append(',').append(i.customer().name()).append(',').append(i.date()).append(',')
                    .append(i.net()).append(',').append(i.tax()).append(',').append(i.total().cents()).append(',').append(i.currency()).append('\n');
        }
        return out.toString();
    }
}
