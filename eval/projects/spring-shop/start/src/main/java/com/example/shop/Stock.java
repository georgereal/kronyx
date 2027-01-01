package com.example.shop;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.stereotype.Component;

/** What the shop has on hand. */
@Component
public class Stock {
    private final Map<String, Integer> quantities = new ConcurrentHashMap<>(Map.of("pen", 100, "book", 5, "lamp", 2));

    public int of(String sku) {
        return quantities.getOrDefault(sku, 0);
    }
}
