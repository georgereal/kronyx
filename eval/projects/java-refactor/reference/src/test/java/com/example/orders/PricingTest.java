package com.example.orders;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.List;
import org.junit.jupiter.api.Test;

class PricingTest {
    private static OrderTotals of(boolean member, long price) {
        return Pricing.totals(new Order("X", "Ann", member, List.of(new Order.Item("a", 1, price))));
    }

    @Test
    void shippingIsFreeFromTheLimit() {
        assertEquals(new OrderTotals(4999, 0, 495, 1044, 6538), of(false, 4999));
        assertEquals(new OrderTotals(5000, 0, 0, 950, 5950), of(false, 5000));
    }

    @Test
    void bigOrdersGetTenPercent() {
        assertEquals(0, of(false, 19999).discount());
        assertEquals(2000, of(false, 20000).discount());
        assertEquals(3000, of(true, 20000).discount());
    }

    @Test
    void anEmptyOrderCostsNothing() {
        assertEquals(new OrderTotals(0, 0, 0, 0, 0), Pricing.totals(new Order("X", "Ann", true, List.of())));
    }
}
