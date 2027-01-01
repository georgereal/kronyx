package com.example.warehouse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class LotsAndOrdersTest {
    private final Warehouse warehouse = new Warehouse();

    @BeforeEach
    void twoLots() {
        warehouse.receive("bolt", 10, 5);
        warehouse.receive("bolt", 5, 6);
    }

    @Test
    void shipsTheOldestFirst() {
        assertEquals(10 * 5 + 2 * 6, warehouse.ship("bolt", 12));
        assertEquals(3 * 6, warehouse.value("bolt"));
    }

    @Test
    void setsAsideAllLinesOrNone() {
        assertThrows(OutOfStockException.class, () -> warehouse.reserve("a", Map.of("bolt", 2, "nut", 1)));
        assertEquals(15, warehouse.available("bolt"));
        warehouse.reserve("a", Map.of("bolt", 12));
        assertEquals("bolt          15 (12 reserved)\n", StockReport.render(warehouse));
        assertThrows(OutOfStockException.class, () -> warehouse.ship("bolt", 4));
        warehouse.cancel("a");
        assertEquals(15, warehouse.available("bolt"));
    }

    @Test
    void takesBackAtTheCostItWentOutWith() {
        warehouse.reserve("a", Map.of("bolt", 12));
        assertEquals(62, warehouse.shipOrder("a"));
        warehouse.takeBack("a", "bolt", 3);
        assertEquals(5 + 2 * 6, warehouse.ship("bolt", 3));
    }

    @Test
    void movesLotsWithTheirCosts() {
        Warehouse other = new Warehouse();
        other.receive("bolt", 1, 9);
        warehouse.transfer("bolt", 11, other);
        assertEquals(9 + 50 + 6, other.ship("bolt", 12));
        assertThrows(IllegalArgumentException.class, () -> warehouse.transfer("bolt", 1, warehouse));
    }

    @Test
    void refusesWrongAmounts() {
        assertThrows(IllegalArgumentException.class, () -> warehouse.receive("bolt", 0, 5));
        assertThrows(IllegalArgumentException.class, () -> warehouse.receive("bolt", 1, -1));
        assertEquals(15, warehouse.stock("bolt"));
    }
}
