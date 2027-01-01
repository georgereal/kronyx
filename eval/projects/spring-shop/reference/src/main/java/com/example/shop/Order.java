package com.example.shop;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

public record Order(long id, List<Item> items, Instant placed, Status status, List<Change> history) {
    public enum Status { NEW, PAID, SHIPPED, CANCELLED }

    public record Item(String sku, int quantity) {
    }

    public record Change(Status status, Instant at) {
    }

    static Order placed(long id, List<Item> items, Instant now) {
        return new Order(id, List.copyOf(items), now, Status.NEW, List.of(new Change(Status.NEW, now)));
    }

    Order with(Status next, Instant now) {
        List<Change> changes = new ArrayList<>(history);
        changes.add(new Change(next, now));
        return new Order(id, items, placed, next, List.copyOf(changes));
    }
}
