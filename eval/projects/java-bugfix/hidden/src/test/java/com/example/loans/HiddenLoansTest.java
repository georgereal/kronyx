package com.example.loans;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.LocalDate;
import java.util.List;
import org.junit.jupiter.api.Test;

class HiddenLoansTest {
    private static final LocalDate DUE = LocalDate.of(2026, 3, 2);
    private final LateReport report = new LateReport(new FeeCalculator(FeePolicy.standard()));

    private static Loan loan(String member, Category category, LocalDate due, int late) {
        return new Loan(member, "Dune", category, due, due.plusDays(late));
    }

    @Test
    void returnOnTheDueDateIsFree() {
        assertTrue(report.lines(List.of(loan("Ann", Category.NORMAL, DUE, 0))).isEmpty());
    }

    @Test
    void theDayAfterCostsOneDay() {
        assertEquals(20, report.lines(List.of(loan("Ann", Category.NORMAL, DUE, 1))).get(0).cents());
    }

    @Test
    void theLimitIsOverAllLoansOfTheMonth() {
        assertEquals(1000, report.lines(List.of(loan("Ann", Category.REFERENCE, DUE, 6), loan("Ann", Category.REFERENCE, DUE, 7))).get(0).cents());
    }

    @Test
    void eachMonthHasItsOwnLimit() {
        assertEquals(1700, report.lines(List.of(loan("Ann", Category.REFERENCE, DUE, 20), loan("Ann", Category.REFERENCE, DUE.plusMonths(1), 7))).get(0).cents());
    }

    @Test
    void theMonthIsThatOfTheReturn() {
        LocalDate due = LocalDate.of(2026, 3, 28);
        assertEquals(1000, report.lines(List.of(loan("Ann", Category.REFERENCE, due, 6), loan("Ann", Category.REFERENCE, LocalDate.of(2026, 4, 1), 7))).get(0).cents());
    }

    @Test
    void sameTotalsAreInNameOrder() {
        List<Loan> loans = List.of(loan("zoe", Category.NORMAL, DUE, 2), loan("Mia", Category.NORMAL, DUE, 2), loan("adam", Category.NORMAL, DUE, 2),
                loan("Bob", Category.NORMAL, DUE, 2), loan("Top", Category.NORMAL, DUE, 9));
        assertEquals(List.of("Top", "adam", "Bob", "Mia", "zoe"), report.lines(loans).stream().map(LateReport.Line::member).toList());
    }
}
