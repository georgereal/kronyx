package com.example.warehouse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.util.LinkedHashMap;
import java.util.Map;
import org.junit.jupiter.api.Test;

class HiddenWarehouseTest {
    private final Warehouse w = new Warehouse();

    private void lots(long... costs) {
        for (long cost : costs) w.receive("pin", 10, cost);
    }

    @Test
    void hiddenOldestUnitsFirst() {
        lots(1, 2, 3);
        assertEquals(10 + 2 * 5, w.ship("pin", 15));
        assertEquals(2 * 5 + 30, w.value("pin"));
        assertEquals(2 * 5 + 3, w.ship("pin", 6));
        assertEquals(0, w.value("none"));
    }

    @Test
    void hiddenReservedUnitsAreNotAvailable() {
        lots(1);
        w.reserve("a", Map.of("pin", 6));
        assertEquals(10, w.stock("pin"));
        assertEquals(4, w.available("pin"));
        assertEquals(10, w.value("pin"));
        assertThrows(OutOfStockException.class, () -> w.ship("pin", 5));
        assertThrows(OutOfStockException.class, () -> w.reserve("b", Map.of("pin", 5)));
        assertThrows(IllegalStateException.class, () -> w.reserve("a", Map.of("pin", 1)));
        assertEquals(4, w.available("pin"));
    }

    @Test
    void hiddenAllLinesOrNone() {
        lots(1);
        w.receive("cap", 1, 1);
        Map<String, Integer> lines = new LinkedHashMap<>();
        lines.put("pin", 3);
        lines.put("cap", 2);
        assertThrows(OutOfStockException.class, () -> w.reserve("a", lines));
        assertEquals(10, w.available("pin"));
        w.reserve("a", Map.of("pin", 1, "cap", 1));
        assertEquals(0, w.available("cap"));
    }

    @Test
    void hiddenAnOrderShipsOrIsCancelled() {
        lots(1, 2);
        w.reserve("a", Map.of("pin", 4));
        w.ship("pin", 8);
        assertEquals(2 + 2 * 2, w.shipOrder("a"));
        assertEquals(8, w.available("pin"));
        assertThrows(IllegalArgumentException.class, () -> w.shipOrder("a"));
        assertThrows(IllegalArgumentException.class, () -> w.cancel("a"));
        w.reserve("b", Map.of("pin", 8));
        w.cancel("b");
        assertEquals(8, w.available("pin"));
        assertThrows(IllegalArgumentException.class, () -> w.cancel("never"));
    }

    @Test
    void hiddenGoodsComeBackInFrontAtTheirCost() {
        lots(1, 2, 3);
        w.reserve("a", Map.of("pin", 15));
        assertEquals(20, w.shipOrder("a"));
        w.takeBack("a", "pin", 7);
        assertEquals(22, w.stock("pin"));
        assertEquals(1, w.ship("pin", 1));
        assertEquals(1, w.ship("pin", 1));
        assertEquals(5 * 2, w.ship("pin", 5));
    }

    @Test
    void hiddenGoodsComeBackInTwoSteps() {
        lots(1, 2, 3);
        w.reserve("a", Map.of("pin", 15));
        w.shipOrder("a");
        w.takeBack("a", "pin", 5);
        w.takeBack("a", "pin", 1);
        assertEquals(1, w.ship("pin", 1));
        assertThrows(IllegalArgumentException.class, () -> w.takeBack("a", "pin", 10));
        w.takeBack("a", "pin", 9);
        assertThrows(IllegalArgumentException.class, () -> w.takeBack("a", "pin", 1));
        assertThrows(IllegalArgumentException.class, () -> w.takeBack("b", "pin", 1));
    }

    @Test
    void hiddenATransferKeepsTheCosts() {
        lots(1, 2);
        Warehouse other = new Warehouse();
        other.receive("pin", 1, 100);
        w.reserve("a", Map.of("pin", 5));
        assertThrows(OutOfStockException.class, () -> w.transfer("pin", 16, other));
        assertEquals(1, other.stock("pin"));
        w.transfer("pin", 12, other);
        assertEquals(100 + 3, other.ship("pin", 4));
        assertEquals(7 + 2, other.ship("pin", 8));
        w.transfer("pin", 1, other);
        assertThrows(IllegalArgumentException.class, () -> w.transfer("pin", 1, w));
        assertEquals(7, w.stock("pin"));
    }

    @Test
    void hiddenWrongAmountsChangeNothing() {
        lots(1);
        Warehouse other = new Warehouse();
        assertThrows(IllegalArgumentException.class, () -> w.receive("pin", 0, 1));
        assertThrows(IllegalArgumentException.class, () -> w.receive("pin", 1, -1));
        assertThrows(IllegalArgumentException.class, () -> w.ship("pin", -1));
        assertThrows(IllegalArgumentException.class, () -> w.reserve("a", Map.of("pin", 0)));
        assertThrows(IllegalArgumentException.class, () -> w.transfer("pin", 0, other));
        w.reserve("a", Map.of("pin", 2));
        w.shipOrder("a");
        assertThrows(IllegalArgumentException.class, () -> w.takeBack("a", "pin", 0));
        assertEquals(8, w.available("pin"));
        assertEquals(8, w.value("pin"));
        w.receive("pin", 1, 0);
        assertEquals(8, w.value("pin"));
    }

    @Test
    void hiddenTheReportNamesWhatIsSetAside() {
        lots(1);
        w.receive("cap", 3, 1);
        w.reserve("a", Map.of("pin", 4));
        assertEquals("cap            3\npin           10 (4 reserved)\n", StockReport.render(w));
        w.cancel("a");
        assertEquals("cap            3\npin           10\n", StockReport.render(w));
    }
}
