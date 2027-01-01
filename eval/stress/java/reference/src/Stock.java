import java.util.List;

public final class Stock {
	private Stock() {}

	/** The names of the items with fewer than `limit` left, in alphabetical order. */
	public static List<String> low(List<Item> items, int limit) {
		return items.stream().filter(i -> i.count() < limit).map(Item::name).sorted().toList();
	}
}
