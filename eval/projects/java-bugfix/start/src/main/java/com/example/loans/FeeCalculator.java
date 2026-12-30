package com.example.loans;

public class FeeCalculator {
    private final FeePolicy policy;

    public FeeCalculator(FeePolicy policy) {
        this.policy = policy;
    }

    /** The fee of one loan in cents, before the monthly limit of its member. */
    public int fee(Loan loan) {
        return Math.toIntExact(DaysLate.of(loan) * policy.feePerDay(loan.category()));
    }

    public FeePolicy policy() {
        return policy;
    }
}
