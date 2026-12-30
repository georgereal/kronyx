# Loans

Works out late fees and prints a report. `mvn test` runs the tests.

- `FeePolicy` holds the daily fee, the grace per category and the monthly limit.
- `FeeCalculator` works out the fee of one loan.
- `LateReport` adds the fees up per member.
