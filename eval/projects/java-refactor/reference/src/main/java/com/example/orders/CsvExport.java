package com.example.orders;

import java.util.List;

public class CsvExport {
    public String export(List<Order> orders) {
        StringBuilder out = new StringBuilder("id,customer,subtotal,discount,shipping,tax,total\n");
        for (Order o : orders) {
            OrderTotals t = Pricing.totals(o);
            out.append(o.getId()).append(',').append(quote(o.customer())).append(',').append(t.subtotal()).append(',').append(t.discount()).append(',')
                    .append(t.shipping()).append(',').append(t.tax()).append(',').append(t.total()).append('\n');
        }
        return out.toString();
    }

    private static String quote(String text) {
        return text.contains(",") || text.contains("\"") ? '"' + text.replace("\"", "\"\"") + '"' : text;
    }
}
