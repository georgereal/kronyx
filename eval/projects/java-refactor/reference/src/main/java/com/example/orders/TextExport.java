package com.example.orders;

import java.util.List;
import java.util.Locale;

public class TextExport {
    public String export(List<Order> orders) {
        StringBuilder out = new StringBuilder();
        long all = 0;
        for (Order order : orders) {
            OrderTotals t = Pricing.totals(order);
            all += t.total();
            out.append(String.format(Locale.ROOT, "%s  %s%n", order.getId(), order.customer()));
            for (Order.Item item : order.getItems()) {
                out.append(String.format(Locale.ROOT, "  %3d x %-12s %9.2f%n", item.quantity(), item.name(), item.quantity() * item.price() / 100.0));
            }
            if (t.discount() > 0) out.append(String.format(Locale.ROOT, "  discount %18.2f%n", -t.discount() / 100.0));
            if (t.shipping() > 0) out.append(String.format(Locale.ROOT, "  shipping %18.2f%n", t.shipping() / 100.0));
            out.append(String.format(Locale.ROOT, "  tax      %18.2f%n  total    %18.2f%n", t.tax() / 100.0, t.total() / 100.0));
        }
        out.append(String.format(Locale.ROOT, "all orders %18.2f%n", all / 100.0));
        return out.toString();
    }
}
