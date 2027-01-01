package com.example.billing;

import java.time.LocalDate;

/** Works out the tax on a net amount, in cents, at the rate of a day. */
public interface TaxRule {
    long tax(long net, LocalDate date);

    /** From July to December 2020 the rates were lower. */
    static boolean lowered(LocalDate date) {
        return date.getYear() == 2020 && date.getMonthValue() >= 7;
    }
}
