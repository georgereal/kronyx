package com.example.shop;

import java.time.Instant;
import java.util.List;

public record Order(long id, List<Item> items, Instant placed) {
    public record Item(String sku, int quantity) {
    }
}
