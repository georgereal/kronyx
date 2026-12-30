package grades;

import java.util.*;

public class Grades {
    static final int PASS = 50;

    static double mean(int[] marks) {
        if (marks.length == 0) return 0;
        double sum = 0;
        for (int m : marks) sum += m;
        return sum / marks.length;
    }

    static int best(int[] marks) {
        int top = marks[0];
        for (int m : marks) if (m > top) top = m;
        return top;
    }

    static String letter(double mean) {
        if (mean >= 80) return "A";
        if (mean >= 65) return "B";
        if (mean >= PASS) return "C";
        return "F";
    }

    static int[] marks(String text) {
        String[] parts = text.split(",");
        int[] out = new int[parts.length];
        for (int i = 0; i < parts.length; i++) out[i] = Integer.parseInt(parts[i].trim());
        return out;
    }

    static int[] dropLowest(int[] marks) {
        if (marks.length < 3) return marks;
        int low = 0;
        for (int i = 1; i < marks.length; i++) if (marks[i] < marks[low]) low = i;
        int[] out = new int[marks.length - 1];
        for (int i = 0, k = 0; i < marks.length; i++) if (i != low) out[k++] = marks[i];
        return out;
    }

    public static void main(String[] args) {
        Map<String, Double> means = new LinkedHashMap<>();
        int passed = 0;
        for (String a : args) {
            int at = a.indexOf('=');
            if (at < 0) { System.err.println("skipped: " + a); continue; }
            String name = a.substring(0, at);
            int[] kept = dropLowest(marks(a.substring(at + 1)));
            double mean = mean(kept);
            means.put(name, mean);
            if (mean >= PASS) passed++;
            System.out.printf("%s %.1f %s best %d%n", name, mean, letter(mean), best(kept));
        }
        String first = null;
        for (String n : means.keySet()) if (first == null || means.get(n) > means.get(first)) first = n;
        System.out.println(passed + " of " + means.size() + " passed, first is " + first);
    }
}
