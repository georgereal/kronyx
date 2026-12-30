package com.example.loans;

import java.time.YearMonth;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** The fees of all members, highest first. */
public class LateReport {
    public record Line(String member, int cents) {
    }

    private record Month(String member, YearMonth month) {
    }

    private final FeeCalculator calculator;

    public LateReport(FeeCalculator calculator) {
        this.calculator = calculator;
    }

    public List<Line> lines(List<Loan> loans) {
        Map<Month, Integer> months = new HashMap<>();
        for (Loan loan : loans) {
            int fee = calculator.fee(loan);
            if (fee > 0) months.merge(new Month(loan.member(), YearMonth.from(loan.returned())), fee, Integer::sum);
        }
        Map<String, Integer> totals = new HashMap<>();
        months.forEach((key, cents) -> totals.merge(key.member(), Math.min(cents, calculator.policy().monthlyLimit()), Integer::sum));
        List<Line> lines = new ArrayList<>();
        totals.forEach((member, cents) -> lines.add(new Line(member, cents)));
        lines.sort(Comparator.comparingInt(Line::cents).reversed()
                .thenComparing(Line::member, String.CASE_INSENSITIVE_ORDER));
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
