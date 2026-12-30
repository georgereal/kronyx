package com.example.orders;

import java.util.List;

public class Order {
    /** Prices are in cents. */
    public record Item(String name, int quantity, long price) {
    }

    private final String id;
    private final String cust;
    private final boolean member;
    private final List<Item> items;

    public Order(String id, String cust, boolean member, List<Item> items) {
        this.id = id;
        this.cust = cust;
        this.member = member;
        this.items = List.copyOf(items);
    }

    public String getId() {
        return id;
    }

    public String customer() {
        return cust;
    }

    public boolean isMember() {
        return member;
    }

    public List<Item> getItems() {
        return items;
    }
}
