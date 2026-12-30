package com.example.orders;

/** The one place that knows rates and limits. Amounts are in cents. */
public final class Pricing {
    private static final long BIG_ORDER = 20000;
    private static final long FREE_SHIPPING_FROM = 5000;
    private static final long SHIPPING = 495;
    private static final double TAX = 0.19;

    private Pricing() {
    }

    public static OrderTotals totals(Order order) {
        long subtotal = 0;
        for (Order.Item item : order.getItems()) subtotal += item.quantity() * item.price();
        long discount = order.isMember() ? subtotal * 5 / 100 : 0;
        if (subtotal >= BIG_ORDER) discount += subtotal * 10 / 100;
        long net = subtotal - discount;
        long shipping = order.getItems().isEmpty() || net >= FREE_SHIPPING_FROM ? 0 : SHIPPING;
        long tax = Math.round((net + shipping) * TAX);
        return new OrderTotals(subtotal, discount, shipping, tax, net + shipping + tax);
    }
}
