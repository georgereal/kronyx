package com.example.orders;

import java.util.List;

public class CsvExport {
    public String export(List<Order> orders) {
        StringBuilder out = new StringBuilder("id,customer,subtotal,discount,shipping,tax,total\n");
        for (Order o : orders) {
            long sub = 0;
            for (Order.Item i : o.getItems()) sub += i.quantity() * i.price();
            long disc = 0;
            if (o.isMember()) disc = sub * 5 / 100;
            if (sub >= 20000) disc += sub * 10 / 100;
            long ship = sub - disc >= 5000 ? 0 : 495;
            if (o.getItems().isEmpty()) ship = 0;
            long tax = Math.round((sub - disc + ship) * 0.19);
            long total = sub - disc + ship + tax;
            out.append(o.getId()).append(',').append(quote(o.getCust())).append(',').append(sub).append(',').append(disc).append(',')
                    .append(ship).append(',').append(tax).append(',').append(total).append('\n');
        }
        return out.toString();
    }

    private static String quote(String text) {
        return text.contains(",") || text.contains("\"") ? '"' + text.replace("\"", "\"\"") + '"' : text;
    }
}
