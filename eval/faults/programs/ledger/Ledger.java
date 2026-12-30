package bank;

import java.io.IOException;
import java.util.List;
import java.util.Map;

public class Ledger {
    public static void main(String[] args) throws IOException {
        if (args.length == 0) {
            System.err.println("Usage: Ledger <file>");
            System.exit(1);
        }
        Accounts accounts = new Accounts();
        List<Entry> entries = new EntryReader().read(args[0]);
        for (Entry e : entries) {
            accounts.post(e);
        }
        for (Map.Entry<String, Long> a : accounts.balances().entrySet()) {
            System.out.println(a.getKey() + ": " + a.getValue());
        }
        System.out.println("entries: " + entries.size() + ", refused: " + accounts.refused());
    }
}
