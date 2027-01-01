package com.example.shop;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class StockController {
    public record Quantity(String sku, int quantity) {
    }

    private final Stock stock;

    public StockController(Stock stock) {
        this.stock = stock;
    }

    @GetMapping("/stock/{sku}")
    public Quantity one(@PathVariable("sku") String sku) {
        return new Quantity(sku, stock.of(sku));
    }
}
