import java.util.List;

public class HiddenReport {
	public static void main(String[] a) {
		System.out.println(Report.of(List.of(new Item("nut", 1), new Item("bolt", 2)), 3) + "|" + Report.of(List.of(), 3));
	}
}
