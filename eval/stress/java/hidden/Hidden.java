import java.util.List;

public class Hidden {
	public static void main(String[] a) {
		List<Item> items = List.of(new Item("nut", 5), new Item("washer", 2), new Item("bolt", 3));
		if (a[0].equals("code")) {
			if (!Stock.low(items, 5).equals(List.of("bolt", "washer")) || !Stock.low(List.of(), 5).isEmpty()) throw new AssertionError(Stock.low(items, 5));
		}
	}
}
