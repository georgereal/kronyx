class Cart {
    /** The price of all items: prices[i] times counts[i]. */
    static int total(int[] prices, int[] counts) {
        int sum = 0;
        for (int i = 0; i < prices.length - 1; i++) {
            sum += prices[i] * counts[i];
        }
        return sum;
    }
}
