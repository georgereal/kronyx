package com.example.billing;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import java.time.LocalDate;
import java.time.YearMonth;
import java.util.List;
import org.junit.jupiter.api.Test;

class BillingTest {
    private static final Customer ANN = new Customer("Ann", false);
    private static final Customer AID = new Customer("Aid", true);

    private static Invoice invoice(int number, Customer customer, String date, LineItem... lines) {
        return new Invoice(number, customer, LocalDate.parse(date), List.of(lines));
    }

    private static Ledger ledger() {
        Ledger ledger = new Ledger();
        ledger.add(invoice(1, ANN, "2024-03-01", new LineItem("LAMP", 2, 5000)));
        ledger.add(invoice(2, AID, "2024-03-09", new LineItem("LAMP", 1, 5000)));
        ledger.add(invoice(3, ANN, "2024-04-01", new LineItem("BOOK-1", 1, 1000)));
        return ledger;
    }

    @Test
    void rules() {
        assertEquals(1900, new StandardTax().tax(10000, LocalDate.parse("2024-03-01")));
        assertEquals(700, new ReducedTax().tax(10000, LocalDate.parse("2024-03-01")));
        TaxRule half = (net, date) -> net / 2;
        assertEquals(50, half.tax(100, LocalDate.parse("2024-03-01")));
    }

    @Test
    void month() {
        assertEquals("Invoices of 2024-03\n1  Ann  119.00 EUR\n2  Aid  50.00 EUR\nTotal 169.00 EUR\n", new MonthlyReport(ledger()).render(YearMonth.of(2024, 3)));
    }

    @Test
    void statement() {
        assertEquals("Ann\n2024-03-01  1  net 100.00 EUR, tax 19.00 EUR\n2024-04-01  3  net 10.00 EUR, tax 0.70 EUR\nOpen: 129.70 EUR\n", new CustomerStatement(ledger()).render(ANN));
    }

    @Test
    void reminder() {
        Invoice big = invoice(1, ANN, "2024-03-01", new LineItem("LAMP", 2, 5000));
        assertEquals("", new Reminder().text(big, LocalDate.parse("2024-03-31")));
        assertEquals("Invoice 1: please pay 124.00 EUR.", new Reminder().text(big, LocalDate.parse("2024-04-01")));
        assertTrue(big.total().cents() > 10000);
    }

    @Test
    void rateOfTheDay() {
        assertEquals(1900, new StandardTax().tax(10000, LocalDate.parse("2020-06-30")));
        assertEquals(1600, new StandardTax().tax(10000, LocalDate.parse("2020-07-01")));
        assertEquals(500, new ReducedTax().tax(10000, LocalDate.parse("2020-12-31")));
        assertEquals(new Money(11600, "EUR"), invoice(1, ANN, "2020-08-01", new LineItem("LAMP", 2, 5000)).total());
    }

    @Test
    void totalsPerCurrency() {
        Ledger ledger = ledger();
        ledger.add(new Invoice(4, ANN, LocalDate.parse("2024-03-20"), List.of(new LineItem("LAMP", 1, 1000)), "CHF"));
        assertTrue(new MonthlyReport(ledger).render(YearMonth.of(2024, 3)).endsWith("4  Ann  11.90 CHF\nTotal 11.90 CHF\nTotal 169.00 EUR\n"));
        assertEquals("number,customer,date,net,tax,total,currency\n4,Ann,2024-03-20,1000,190,1190,CHF\n", new CsvExport().export(ledger.of(ANN).subList(2, 3)));
    }
}
