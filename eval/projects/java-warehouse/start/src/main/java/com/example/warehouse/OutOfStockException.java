package com.example.warehouse;

public class OutOfStockException extends RuntimeException {
    public OutOfStockException(String sku, int wanted, int there) {
        super(sku + ": " + wanted + " wanted, " + there + " there");
    }
}
