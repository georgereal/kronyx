package com.example.orders;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class HiddenOrdersTest {
    private static List<Order> orders() {
        List<Order> out = new ArrayList<>();
        long[] prices = {1, 99, 4999, 5000, 5263, 5264, 19999, 20000, 33333};
        for (long price : prices) {
            for (boolean member : new boolean[] {false, true}) {
                out.add(new Order("N" + out.size(), "A & <B>, \"C\"", member, List.of(new Order.Item("thing", 1, price), new Order.Item("nut", 3, 1))));
            }
        }
        out.add(new Order("E", "Empty", true, List.of()));
        return out;
    }

    private static String source(String name) throws Exception {
        return Files.readString(Path.of("src/main/java/com/example/orders/" + name + ".java"));
    }

    @Test
    void csvOutputUnchanged() {
        assertEquals("4786e0a8", Integer.toHexString(new CsvExport().export(orders()).hashCode()));
    }

    @Test
    void textOutputUnchanged() {
        assertEquals("cfd270a", Integer.toHexString(new TextExport().export(orders()).hashCode()));
    }

    @Test
    void htmlOutputUnchanged() {
        assertEquals("fb6fa0f3", Integer.toHexString(new HtmlExport().export(orders()).hashCode()));
    }

    @Test
    void pricingGivesTheAmounts() {
        Order order = new Order("X", "Ann", true, List.of(new Order.Item("a", 2, 10000)));
        assertEquals(new OrderTotals(20000, 3000, 0, 3230, 20230), Pricing.totals(order));
    }

    @Test
    void noExporterKeepsRatesOrLimits() throws Exception {
        for (String name : List.of("CsvExport", "TextExport", "HtmlExport")) {
            String text = source(name);
            assertTrue(text.contains("Pricing"), name + " does not use Pricing");
            assertFalse(text.matches("(?s).*(?:0\\.19|\\b495\\b|\\b4_95\\b|\\b20000\\b|\\b200_00\\b|\\b5000\\b|\\b50_00\\b).*"), name + " still holds a rate or a limit");
        }
    }

    @Test
    void theCustomerMethodIsRenamed() throws Exception {
        assertEquals("Ann", new Order("X", "Ann", true, List.of()).customer());
        assertFalse(source("Order").contains("getCust"));
    }
}
