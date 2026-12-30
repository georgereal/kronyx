package bank;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;

public class EntryReader {
    public List<Entry> read(String path) throws IOException {
        List<Entry> out = new ArrayList<>();
        for (String line : Files.readAllLines(Paths.get(path))) {
            Entry e = parse(line);
            if (e != null) {
                out.add(e);
            }
        }
        return out;
    }

    private Entry parse(String line) {
        String text = line.strip();
        if (text.isEmpty() || text.startsWith("#")) {
            return null;
        }
        String[] parts = text.split(";");
        String account = parts[0].toLowerCase();
        String kind = parts[1];
        long amount = Long.parseLong(parts[2].replace("_", ""));
        return new Entry(account, kind, amount);
    }
}
