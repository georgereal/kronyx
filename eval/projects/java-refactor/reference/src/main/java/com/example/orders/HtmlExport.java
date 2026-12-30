package com.example.orders;

import java.util.List;
import java.util.Locale;

public class HtmlExport {
    public String export(List<Order> orders) {
        StringBuilder out = new StringBuilder("<table>\n");
        for (Order o : orders) {
            out.append("<tr><td>").append(o.getId()).append("</td><td>").append(escape(o.customer())).append("</td><td>")
                    .append(money(Pricing.totals(o).total())).append("</td></tr>\n");
        }
        return out.append("</table>\n").toString();
    }

    private static String money(long cents) {
        return String.format(Locale.ROOT, "%.2f", cents / 100.0);
    }

    private static String escape(String text) {
        return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }
}
