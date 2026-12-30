package billing;

import java.math.BigDecimal;

interface Discount {
    BigDecimal apply(BigDecimal amount, int quantity);

    class None implements Discount {
        public BigDecimal apply(BigDecimal amount, int quantity) {
            return amount;
        }
    }

    class Percent implements Discount {
        private final int percent;

        Percent(int percent) {
            this.percent = percent;
        }

        public BigDecimal apply(BigDecimal amount, int quantity) {
            return amount.multiply(BigDecimal.valueOf(100 - percent)).divide(BigDecimal.valueOf(100));
        }
    }

    class Bulk implements Discount {
        private static final int FROM = 10;

        public BigDecimal apply(BigDecimal amount, int quantity) {
            if (quantity >= FROM) {
                return amount.subtract(new BigDecimal("5"));
            }
            return amount;
        }
    }

    static Discount named(String name) {
        if (name.equals("bulk")) {
            return new Bulk();
        }
        if (name.endsWith("%")) {
            return new Percent(Integer.parseInt(name.substring(0, name.length() - 1)));
        }
        return new None();
    }
}
