import java.util.List;

public class StockTest {
	public static void main(String[] args) {
		List<String> low = Stock.low(List.of(new Item("nut", 5), new Item("washer", 2), new Item("bolt", 3)), 5);
		if (!low.equals(List.of("bolt", "washer"))) throw new AssertionError(low);
	}
}
