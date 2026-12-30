package com.example.orders;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;
import org.junit.jupiter.api.Test;

class ExportTest {
    private final Order small = new Order("A1", "Ann, Lee", false, List.of(new Order.Item("pen", 2, 150)));

    @Test
    void csv() {
        assertEquals("id,customer,subtotal,discount,shipping,tax,total\nA1,\"Ann, Lee\",300,0,495,151,946\n", new CsvExport().export(List.of(small)));
    }

    @Test
    void html() {
        assertTrue(new HtmlExport().export(List.of(small)).contains("<td>Ann, Lee</td><td>9.46</td>"));
    }

    @Test
    void customerName() {
        assertEquals("Ann, Lee", small.customer());
    }
}
