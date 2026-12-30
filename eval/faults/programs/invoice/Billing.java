package billing;

import java.io.IOException;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.TreeMap;

public class Billing {
    record Line(String customer, LocalDate day, BigDecimal price, int quantity, Discount discount) {
        BigDecimal total() {
            return discount.apply(price.multiply(BigDecimal.valueOf(quantity)), quantity);
        }
    }

    private final Map<String, List<Line>> byCustomer = new TreeMap<>();
    private int skipped;

    void load(Path file) throws IOException {
        for (String row : Files.readAllLines(file)) {
            Optional<Line> line = parse(row);
            if (line.isPresent()) {
                byCustomer.computeIfAbsent(line.get().customer(), k -> new ArrayList<>()).add(line.get());
            } else {
                skipped++;
            }
        }
    }

    private Optional<Line> parse(String row) {
        String[] parts = row.split("\\|");
        if (parts.length < 4) {
            return Optional.empty();
        }
        try {
            LocalDate day = LocalDate.parse(parts[1].trim());
            BigDecimal price = new BigDecimal(parts[2].trim());
            int quantity = Integer.parseInt(parts[3].trim());
            String discount = parts.length > 4 ? parts[4].trim() : "";
            return Optional.of(new Line(parts[0].trim(), day, price, quantity, Discount.named(discount)));
        } catch (RuntimeException e) {
            return Optional.empty();
        }
    }

    void print(LocalDate today) {
        BigDecimal all = BigDecimal.ZERO;
        for (Map.Entry<String, List<Line>> e : byCustomer.entrySet()) {
            BigDecimal sum = BigDecimal.ZERO;
            int late = 0;
            for (Line line : e.getValue()) {
                sum = sum.add(line.total());
                if (line.day().plusDays(30).isBefore(today)) {
                    late++;
                }
            }
            all = all.add(sum);
            System.out.println(e.getKey() + " owes " + sum.setScale(2, RoundingMode.HALF_UP) + (late > 0 ? " (" + late + " late)" : ""));
        }
        System.out.println("All: " + all.setScale(2, RoundingMode.HALF_UP));
        System.out.println("Skipped: " + skipped);
    }

    public static void main(String[] args) throws IOException {
        Billing billing = new Billing();
        billing.load(Path.of(args[0]));
        billing.print(LocalDate.parse(args[1]));
    }
}
