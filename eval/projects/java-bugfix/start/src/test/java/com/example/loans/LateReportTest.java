package com.example.loans;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.LocalDate;
import java.util.List;
import org.junit.jupiter.api.Test;

class LateReportTest {
    private final LateReport report = new LateReport(new FeeCalculator(FeePolicy.standard()));

    @Test
    void aBookStillOutCostsNothing() {
        assertTrue(report.lines(List.of(new Loan("Ann", "Dune", Category.NORMAL, LocalDate.of(2026, 3, 1), null))).isEmpty());
    }

    @Test
    void aBookReturnedEarlyCostsNothing() {
        assertTrue(report.lines(List.of(new Loan("Ann", "Dune", Category.NORMAL, LocalDate.of(2026, 3, 10), LocalDate.of(2026, 3, 9)))).isEmpty());
    }

    @Test
    void theHighestTotalComesFirst() {
        LocalDate due = LocalDate.of(2026, 3, 1);
        List<LateReport.Line> lines = report.lines(List.of(
                new Loan("Ann", "Dune", Category.NORMAL, due, due.plusDays(3)),
                new Loan("Bob", "Emma", Category.REFERENCE, due, due.plusDays(3))));
        assertEquals("Bob", lines.get(0).member());
        assertEquals("Ann", lines.get(1).member());
    }
}
