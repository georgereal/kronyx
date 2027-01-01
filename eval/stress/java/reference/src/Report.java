import java.util.List;

public final class Report {
	private Report() {}

	public static String of(List<Item> items, int limit) {
		List<String> names = Stock.low(items, limit);
		return names.isEmpty() ? "Nothing is low" : "LOW (" + names.size() + "): " + String.join(", ", names);
	}
}
