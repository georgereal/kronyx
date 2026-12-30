package com.example.loans;

import java.util.Map;

/** Amounts are in cents. */
public record FeePolicy(Map<Category, Integer> dailyFee, int monthlyLimit) {
    public static FeePolicy standard() {
        return new FeePolicy(Map.of(Category.NORMAL, 20, Category.SHORT_TERM, 50, Category.REFERENCE, 100), 1000);
    }

    public int feePerDay(Category category) {
        return dailyFee.getOrDefault(category, 0);
    }
}
