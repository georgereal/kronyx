import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Properties;

public final class Cli {
	public static void main(String[] args) throws Exception {
		String file = null;
		Integer limit = null;
		for (String a : args) {
			if (a.startsWith("--limit=")) limit = Integer.parseInt(a.substring(8));
			else file = a;
		}
		if (limit == null) {
			Properties p = new Properties();
			Path settings = Path.of("stock.properties");
			if (Files.exists(settings)) try (InputStream in = Files.newInputStream(settings)) { p.load(in); }
			limit = Integer.parseInt(p.getProperty("limit", "10"));
		}
		System.out.println(Report.of(Items.read(Path.of(file)), limit));
	}
}
