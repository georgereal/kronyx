package com.example.orders;

import java.util.List;
import java.util.Locale;

public class TextExport {
    private static final double TAX = 0.19;

    public String export(List<Order> orders) {
        StringBuilder out = new StringBuilder();
        long all = 0;
        for (Order order : orders) {
            long subtotal = order.getItems().stream().mapToLong(i -> i.quantity() * i.price()).sum();
            long discount = (order.isMember() ? subtotal * 5 / 100 : 0) + (subtotal >= 200_00 ? subtotal * 10 / 100 : 0);
            long net = subtotal - discount;
            long shipping = order.getItems().isEmpty() || net >= 50_00 ? 0 : 4_95;
            long tax = Math.round((net + shipping) * TAX);
            long total = net + shipping + tax;
            all += total;
            out.append(String.format(Locale.ROOT, "%s  %s%n", order.getId(), order.getCust()));
            for (Order.Item item : order.getItems()) {
                out.append(String.format(Locale.ROOT, "  %3d x %-12s %9.2f%n", item.quantity(), item.name(), item.quantity() * item.price() / 100.0));
            }
            if (discount > 0) out.append(String.format(Locale.ROOT, "  discount %18.2f%n", -discount / 100.0));
            if (shipping > 0) out.append(String.format(Locale.ROOT, "  shipping %18.2f%n", shipping / 100.0));
            out.append(String.format(Locale.ROOT, "  tax      %18.2f%n  total    %18.2f%n", tax / 100.0, total / 100.0));
        }
        out.append(String.format(Locale.ROOT, "all orders %18.2f%n", all / 100.0));
        return out.toString();
    }
}
