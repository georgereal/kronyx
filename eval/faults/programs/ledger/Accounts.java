package bank;

import java.util.LinkedHashMap;
import java.util.Map;

public class Accounts {
    private final Map<String, Long> balances = new LinkedHashMap<>();
    private int refused;

    public void post(Entry e) {
        long now = balances.getOrDefault(e.getAccount(), 0L);
        if (e.getKind().equals("out")) {
            if (now < e.getAmount()) {
                refused++;
                System.err.println("refused: " + e.getAccount() + " has " + now + ", asked " + e.getAmount());
                return;
            }
            balances.put(e.getAccount(), now - e.getAmount());
        } else {
            balances.put(e.getAccount(), now + e.getAmount());
        }
    }

    public Map<String, Long> balances() {
        return balances;
    }

    public int refused() {
        return refused;
    }
}
