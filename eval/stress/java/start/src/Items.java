import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

public final class Items {
	private Items() {}

	/** The items of a stock file: one `name,count` a line. */
	public static List<Item> read(Path file) throws IOException {
		List<Item> items = new ArrayList<>();
		for (String line : Files.readAllLines(file)) {
			String[] cells = line.split(",");
			items.add(new Item(cells[0], Integer.parseInt(cells[1].trim())));
		}
		return items;
	}
}
