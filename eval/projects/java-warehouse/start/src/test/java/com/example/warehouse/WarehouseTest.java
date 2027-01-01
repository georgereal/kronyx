package com.example.warehouse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import org.junit.jupiter.api.Test;

class WarehouseTest {
    private final Warehouse warehouse = new Warehouse();

    @Test
    void countsWhatComesAndGoes() {
        warehouse.receive("bolt", 10, 5);
        warehouse.receive("bolt", 5, 6);
        warehouse.ship("bolt", 12);
        assertEquals(3, warehouse.stock("bolt"));
        assertThrows(OutOfStockException.class, () -> warehouse.ship("bolt", 4));
        assertEquals(3, warehouse.stock("bolt"));
    }

    @Test
    void reportsByName() {
        warehouse.receive("nut", 7, 1);
        warehouse.receive("bolt", 10, 5);
        warehouse.ship("nut", 7);
        assertEquals("bolt          10\nnut            0\n", StockReport.render(warehouse));
    }
}
