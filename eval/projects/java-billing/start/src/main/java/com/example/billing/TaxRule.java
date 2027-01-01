package com.example.billing;

/** Works out the tax on a net amount, in cents. */
public interface TaxRule {
    long tax(long net);
}
