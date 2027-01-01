package com.example.billing;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import java.time.LocalDate;
import java.time.YearMonth;
import java.util.Arrays;
import java.util.List;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;

class HiddenBillingTest {
    private static final Customer ANN = new Customer("Ann", false);
    private static final Customer AID = new Customer("Aid", true);

    private static Invoice invoice(int number, Customer customer, String date, String currency, LineItem line) {
        return new Invoice(number, customer, LocalDate.parse(date), List.of(line), currency);
    }

    private static Ledger mixed() {
        Ledger ledger = new Ledger();
        ledger.add(invoice(1, ANN, "2020-07-01", "USD", new LineItem("LAMP", 1, 10000)));
        ledger.add(new Invoice(2, ANN, LocalDate.parse("2020-07-02"), List.of(new LineItem("BOOK-7", 2, 1000))));
        ledger.add(invoice(3, AID, "2020-07-31", "CHF", new LineItem("LAMP", 1, 5)));
        ledger.add(invoice(4, ANN, "2020-07-31", "USD", new LineItem("LAMP", 1, 1000)));
        return ledger;
    }

    @Test
    void theRateIsTheOneOfTheDay() {
        long[] standard = Stream.of("2020-06-30", "2020-07-01", "2020-12-31", "2021-01-01").mapToLong(d -> new StandardTax().tax(1000, LocalDate.parse(d))).toArray();
        assertArrayEquals(new long[] {190, 160, 160, 190}, standard);
        long[] reduced = Stream.of("2020-06-30", "2020-07-01", "2020-12-31", "2021-01-01").mapToLong(d -> new ReducedTax().tax(1000, LocalDate.parse(d))).toArray();
        assertArrayEquals(new long[] {70, 50, 50, 70}, reduced);
        assertEquals(0, new NoTax().tax(1000, LocalDate.parse("2020-08-01")));
    }

    @Test
    void theOldTaxMethodIsGone() {
        assertEquals(1, Arrays.stream(TaxRule.class.getMethods()).filter(m -> m.getName().equals("tax")).count());
    }

    @Test
    void anInvoiceTakesTheRateOfItsDateAndItsCurrency() {
        assertEquals(new Money(11600, "USD"), invoice(1, ANN, "2020-07-01", "USD", new LineItem("LAMP", 1, 10000)).total());
        assertEquals(new Money(11900, "EUR"), new Invoice(1, ANN, LocalDate.parse("2021-01-01"), List.of(new LineItem("LAMP", 1, 10000))).total());
        assertEquals(new Money(10000, "EUR"), new Invoice(1, AID, LocalDate.parse("2020-07-01"), List.of(new LineItem("LAMP", 1, 10000))).total());
    }

    @Test
    void sumsAreKeptApartByCurrency() {
        assertEquals(List.of(new Money(5, "CHF"), new Money(2100, "EUR"), new Money(12760, "USD")), Totals.sum(mixed().in(YearMonth.of(2020, 7))));
    }

    @Test
    void theMonthHasATotalForEachCurrency() {
        assertEquals("Invoices of 2020-07\n1  Ann  116.00 USD\n2  Ann  21.00 EUR\n3  Aid  0.05 CHF\n4  Ann  11.60 USD\nTotal 0.05 CHF\nTotal 21.00 EUR\nTotal 127.60 USD\n", new MonthlyReport(mixed()).render(YearMonth.of(2020, 7)));
    }

    @Test
    void theStatementShowsEachAmountInItsCurrency() {
        assertEquals("Ann\n2020-07-01  1  net 100.00 USD, tax 16.00 USD\n2020-07-02  2  net 20.00 EUR, tax 1.00 EUR\n2020-07-31  4  net 10.00 USD, tax 1.60 USD\nOpen: 21.00 EUR\nOpen: 127.60 USD\n", new CustomerStatement(mixed()).render(ANN));
    }

    @Test
    void theReminderStaysInTheCurrency() {
        LocalDate late = LocalDate.parse("2024-06-01");
        assertEquals("Invoice 1: please pay 124.00 USD.", new Reminder().text(invoice(1, ANN, "2024-03-01", "USD", new LineItem("LAMP", 1, 10000)), late));
        assertEquals("Invoice 2: please pay 100.00 CHF.", new Reminder().text(invoice(2, AID, "2024-03-01", "CHF", new LineItem("LAMP", 1, 10000)), late));
    }

    @Test
    void theExportHasTheCurrencyLast() {
        assertEquals("number,customer,date,net,tax,total,currency\n3,Aid,2020-07-31,5,0,5,CHF\n", new CsvExport().export(mixed().of(AID)));
    }

    @Test
    void aMonthWithoutInvoicesLooksAsBefore() {
        assertEquals("Invoices of 2024-03\nTotal 0.00 EUR\n", new MonthlyReport(new Ledger()).render(YearMonth.of(2024, 3)));
    }
}
