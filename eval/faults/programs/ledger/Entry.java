package bank;

public class Entry {
    private final String account;
    private final String kind;
    private final long amount;

    public Entry(String account, String kind, long amount) {
        this.account = account;
        this.kind = kind;
        this.amount = amount;
    }

    public String getAccount() {
        return account;
    }

    public String getKind() {
        return kind;
    }

    public long getAmount() {
        return amount;
    }
}
