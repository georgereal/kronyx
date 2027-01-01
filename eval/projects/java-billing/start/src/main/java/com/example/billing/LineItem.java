package com.example.billing;

public record LineItem(String sku, int quantity, long cents) {
    public long net() {
        return quantity * cents;
    }
}
