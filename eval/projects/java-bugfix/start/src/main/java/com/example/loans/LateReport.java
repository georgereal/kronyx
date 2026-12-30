package com.example.loans;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** The fees of all members, highest first. */
public class LateReport {
    public record Line(String member, int cents) {
    }

    private final FeeCalculator calculator;

    public LateReport(FeeCalculator calculator) {
        this.calculator = calculator;
    }

    public List<Line> lines(List<Loan> loans) {
        Map<String, Integer> totals = new HashMap<>();
        for (Loan loan : loans) {
            int fee = Math.min(calculator.fee(loan), calculator.policy().monthlyLimit());
            if (fee > 0) totals.merge(loan.member(), fee, Integer::sum);
        }
        List<Line> lines = new ArrayList<>();
        totals.forEach((member, cents) -> lines.add(new Line(member, cents)));
        lines.sort((a, b) -> Integer.compare(b.cents(), a.cents()));
        return lines;
    }

    public String render(List<Loan> loans) {
        StringBuilder out = new StringBuilder();
        for (Line line : lines(loans)) {
            out.append(String.format("%-12s %6.2f%n", line.member(), line.cents() / 100.0));
        }
        return out.toString();
    }
}
