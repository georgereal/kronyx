package com.example.orders;

import java.util.List;
import java.util.Locale;

public class HtmlExport {
    private static final long FREE_SHIPPING_FROM = 5000;
    private static final long SHIPPING = 495;

    public String export(List<Order> orders) {
        StringBuilder out = new StringBuilder("<table>\n");
        for (Order o : orders) {
            out.append("<tr><td>").append(o.getId()).append("</td><td>").append(escape(o.getCust())).append("</td><td>")
                    .append(money(totalOf(o))).append("</td></tr>\n");
        }
        return out.append("</table>\n").toString();
    }

    private long totalOf(Order o) {
        long amount = 0;
        for (Order.Item i : o.getItems()) amount += i.quantity() * i.price();
        long off = o.isMember() ? amount * 5 / 100 : 0;
        if (amount >= 20000) off += amount / 10;
        amount -= off;
        if (!o.getItems().isEmpty() && amount < FREE_SHIPPING_FROM) amount += SHIPPING;
        return amount + Math.round(amount * 0.19);
    }

    private static String money(long cents) {
        return String.format(Locale.ROOT, "%.2f", cents / 100.0);
    }

    private static String escape(String text) {
        return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }
}
