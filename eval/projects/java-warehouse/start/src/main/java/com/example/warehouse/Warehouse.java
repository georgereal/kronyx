package com.example.warehouse;

import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;

public class Warehouse {
    private final TreeMap<String, Integer> quantities = new TreeMap<>();

    /** Adds units that cost `unitCost` cents each. */
    public void receive(String sku, int quantity, long unitCost) {
        quantities.merge(sku, quantity, Integer::sum);
    }

    public void ship(String sku, int quantity) {
        int there = stock(sku);
        if (quantity > there) throw new OutOfStockException(sku, quantity, there);
        quantities.put(sku, there - quantity);
    }

    /** Units on hand. */
    public int stock(String sku) {
        return quantities.getOrDefault(sku, 0);
    }

    /** All goods the warehouse ever had, by name. */
    public Set<String> skus() {
        return new TreeSet<>(quantities.keySet());
    }
}
