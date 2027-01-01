package com.example.billing;

/** An amount in the smallest unit of its currency. */
public record Money(long cents, String currency) {
}
