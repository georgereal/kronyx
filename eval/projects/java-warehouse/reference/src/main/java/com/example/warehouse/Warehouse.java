package com.example.warehouse;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;

public class Warehouse {
    private final TreeMap<String, Lots> goods = new TreeMap<>();
    /** What is set aside, by order. */
    private final Map<String, Map<String, Integer>> reserved = new HashMap<>();
    /** What an order got and still has, by order. */
    private final Map<String, Map<String, Lots>> shipped = new HashMap<>();

    /** Adds units that cost `unitCost` cents each. */
    public void receive(String sku, int quantity, long unitCost) {
        checkQuantity(quantity);
        if (unitCost < 0) throw new IllegalArgumentException("a cost cannot be negative: " + unitCost);
        goods.computeIfAbsent(sku, s -> new Lots()).add(new Lots.Lot(quantity, unitCost));
    }

    /** Ships the oldest units and returns what they cost. */
    public long ship(String sku, int quantity) {
        checkAvailable(sku, quantity);
        return Lots.cost(goods.get(sku).take(quantity));
    }

    /** Sets units aside: all lines or none. */
    public void reserve(String order, Map<String, Integer> lines) {
        if (reserved.containsKey(order)) throw new IllegalStateException(order + " already has a reservation");
        lines.values().forEach(Warehouse::checkQuantity);
        lines.forEach(this::checkAvailable);
        reserved.put(order, Map.copyOf(lines));
    }

    /** Ships what is set aside for an order and returns what it cost. */
    public long shipOrder(String order) {
        long cost = 0;
        Map<String, Integer> lines = release(order);
        Map<String, Lots> had = shipped.computeIfAbsent(order, o -> new HashMap<>());
        for (Map.Entry<String, Integer> line : lines.entrySet()) {
            List<Lots.Lot> taken = goods.get(line.getKey()).take(line.getValue());
            taken.forEach(had.computeIfAbsent(line.getKey(), s -> new Lots())::add);
            cost += Lots.cost(taken);
        }
        return cost;
    }

    public void cancel(String order) {
        release(order);
    }

    /** Units of a shipped order come back at the cost they went out with. */
    public void takeBack(String order, String sku, int quantity) {
        checkQuantity(quantity);
        Lots had = shipped.getOrDefault(order, Map.of()).get(sku);
        if (had == null || had.quantity() < quantity) throw new IllegalArgumentException(order + " does not have " + quantity + " of " + sku);
        goods.get(sku).putInFront(had.takeLast(quantity));
    }

    /** Moves the oldest units with their costs. */
    public void transfer(String sku, int quantity, Warehouse to) {
        if (to == this) throw new IllegalArgumentException("a transfer needs another warehouse");
        checkAvailable(sku, quantity);
        goods.get(sku).take(quantity).forEach(to.goods.computeIfAbsent(sku, s -> new Lots())::add);
    }

    /** Units on hand, with those that are set aside. */
    public int stock(String sku) {
        return goods.containsKey(sku) ? goods.get(sku).quantity() : 0;
    }

    public int available(String sku) {
        return stock(sku) - reserved.values().stream().mapToInt(lines -> lines.getOrDefault(sku, 0)).sum();
    }

    /** What the units on hand cost. */
    public long value(String sku) {
        return goods.containsKey(sku) ? goods.get(sku).value() : 0;
    }

    /** All goods the warehouse ever had, by name. */
    public Set<String> skus() {
        return new TreeSet<>(goods.keySet());
    }

    private Map<String, Integer> release(String order) {
        Map<String, Integer> lines = reserved.remove(order);
        if (lines == null) throw new IllegalArgumentException(order + " has no reservation");
        return lines;
    }

    private void checkAvailable(String sku, int quantity) {
        checkQuantity(quantity);
        int there = available(sku);
        if (quantity > there) throw new OutOfStockException(sku, quantity, there);
    }

    private static void checkQuantity(int quantity) {
        if (quantity < 1) throw new IllegalArgumentException("a quantity is at least 1: " + quantity);
    }
}
