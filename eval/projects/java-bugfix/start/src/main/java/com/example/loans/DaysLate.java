package com.example.loans;

import java.time.LocalDate;
import java.time.temporal.ChronoUnit;

final class DaysLate {
    private DaysLate() {
    }

    /** How many days a loan is late: 0 when it came back in time or is not back yet. */
    static long of(Loan loan) {
        LocalDate returned = loan.returned();
        if (returned == null || returned.isBefore(loan.due())) return 0;
        return ChronoUnit.DAYS.between(loan.due(), returned) + 1;
    }
}
