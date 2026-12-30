package com.example.orders;

/** The amounts of one order, in cents. */
public record OrderTotals(long subtotal, long discount, long shipping, long tax, long total) {
}
