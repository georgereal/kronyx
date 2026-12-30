package com.example.loans;

import java.time.LocalDate;

/** One book lent to one member. {@code returned} is null while the book is still out. */
public record Loan(String member, String title, Category category, LocalDate due, LocalDate returned) {
    public Loan {
        if (member == null || member.isBlank()) throw new IllegalArgumentException("member is required");
        if (due == null) throw new IllegalArgumentException("due is required");
    }
}
