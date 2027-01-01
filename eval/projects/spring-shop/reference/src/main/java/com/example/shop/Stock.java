package com.example.shop;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

/** What the shop has on hand. */
@Component
public class Stock {
    private final Map<String, Integer> quantities = new HashMap<>(Map.of("pen", 100, "book", 5, "lamp", 2));

    public synchronized int of(String sku) {
        return quantities.getOrDefault(sku, 0);
    }

    /** Takes all items, or none. */
    public synchronized void take(List<Order.Item> items) {
        Map<String, Long> wanted = new TreeMap<>();
        items.forEach(i -> wanted.merge(i.sku(), (long) i.quantity(), Long::sum));
        wanted.forEach((sku, n) -> {
            if (n > of(sku)) throw new ShopException(HttpStatus.CONFLICT, "not enough of " + sku);
        });
        items.forEach(i -> quantities.merge(i.sku(), -i.quantity(), Integer::sum));
    }

    public synchronized void giveBack(List<Order.Item> items) {
        items.forEach(i -> quantities.merge(i.sku(), i.quantity(), Integer::sum));
    }
}
