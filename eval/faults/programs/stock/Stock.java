package shop;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

public class Stock {
    record Item(String code, String name, long cents, int count) {}

    static int repeated = 0;

    public static void main(String[] args) throws IOException {
        List<String> paths = new ArrayList<>();
        String sort = null;
        int top = Integer.MAX_VALUE;
        for (String arg : args) {
            if (arg.startsWith("--sort=")) {
                sort = arg.substring("--sort=".length());
            } else if (arg.startsWith("--top=")) {
                top = Integer.parseInt(arg.substring("--top=".length()));
            } else if (arg.endsWith(".csv")) {
                paths.add(arg);
            } else {
                System.err.println("Unsupported file: " + arg);
                System.exit(2);
            }
        }
        Set<String> seen = new LinkedHashSet<>();
        List<Item> items = new ArrayList<>();
        for (String path : paths) {
            read(path, seen, items);
        }
        if ("price".equals(sort)) {
            items.sort(Comparator.comparingLong(Item::cents).reversed());
        } else if ("name".equals(sort)) {
            items.sort(Comparator.comparing(Item::name, String.CASE_INSENSITIVE_ORDER));
        }
        long total = 0;
        int shown = 0;
        for (Item item : items) {
            if (shown >= top) {
                break;
            }
            long value = item.cents() * item.count();
            total += value;
            shown++;
            System.out.println(item.code() + " | " + item.name() + " | " + money(value));
        }
        System.out.println("Total: " + money(total));
        if (repeated > 0) {
            System.err.println("Skipped " + repeated + " repeated code(s)");
        }
    }

    static void read(String path, Set<String> seen, List<Item> items) throws IOException {
        List<String> lines = Files.readAllLines(Path.of(path));
        for (int i = 1; i < lines.size(); i++) {
            String line = lines.get(i);
            if (line.isBlank()) {
                continue;
            }
            String[] cells = line.split(",");
            String code = cells[0].trim();
            String name = cells[1].trim();
            long cents = parsePrice(cells[2].trim());
            if (cents < 0) {
                System.err.println(path + " line " + (i + 1) + ": bad price " + cells[2].trim());
                continue;
            }
            int count = Integer.parseInt(cells[3].trim());
            if (!seen.add(code)) {
                repeated++;
                continue;
            }
            items.add(new Item(code, name, cents, count));
        }
    }

    static long parsePrice(String text) {
        try {
            return Math.round(Double.parseDouble(text) * 100);
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    static String money(long cents) {
        return String.format("%d.%02d", cents / 100, cents % 100);
    }
}
