package com.threadestimator;

import java.io.IOException;
import java.io.PrintStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;

/** Reference implementation for the eval's functional checks (not shipped). */
public class ThreadEstimator {
    record Repo(String url, String name, long bytes) {}

    public static void main(String[] args) { System.exit(run(args, System.out, System.err)); }

    static int run(String[] args, PrintStream out, PrintStream err) {
        List<String> paths = new ArrayList<>();
        String sort = null, format = "default"; int top = -1;
        for (String a : args) {
            if (a.startsWith("--sort=")) sort = a.substring(7);
            else if (a.startsWith("--top=")) top = Integer.parseInt(a.substring(6));
            else if (a.startsWith("--format=")) format = a.substring(9);
            else paths.add(a);
        }
        if (paths.isEmpty()) {
            try { new ExcelReader(Config.DEFAULT_INPUT).read(); return 0; }
            catch (IOException e) { err.println("Error: " + e.getMessage()); return 1; }
        }
        List<Repo> rows = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        int dups = 0;
        for (String p : paths) {
            if (p.endsWith(".xlsx")) {
                // The existing reader, unchanged: it prints its rows, so they are captured and read back.
                java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
                PrintStream saved = System.out;
                System.setOut(new PrintStream(buf));
                try { new ExcelReader(p).read(); } catch (IOException e) { System.setOut(saved); err.println("Cannot read " + p); return 1; }
                finally { System.setOut(saved); }
                for (String line : buf.toString().split("\\R")) {
                    java.util.regex.Matcher m = java.util.regex.Pattern.compile("^\\[(.*)\\]\\((.*)\\),(.*),(.*)$").matcher(line);
                    if (!m.matches()) continue;
                    Long bytes = parse(m.group(4));
                    if (bytes == null) continue;
                    if (!seen.add(m.group(2))) { dups++; continue; }
                    rows.add(new Repo(m.group(2), m.group(1), bytes));
                }
                continue;
            }
            if (!p.endsWith(".csv")) { err.println("Unsupported input: " + p); return 1; }
            List<String> lines;
            try { lines = Files.readAllLines(Path.of(p)); } catch (IOException e) { err.println("Cannot read " + p); return 1; }
            String[] head = lines.get(0).toLowerCase().split(",");
            int u = Arrays.asList(head).indexOf("githuburl"), n = Arrays.asList(head).indexOf("reponame"), s = Arrays.asList(head).indexOf("filesize");
            for (int i = 1; i < lines.size(); i++) {
                if (lines.get(i).isBlank()) continue;
                String[] c = lines.get(i).split(",");
                Long bytes = parse(c[s]);
                if (bytes == null) { err.println("Skipping " + Path.of(p).getFileName() + " line " + (i + 1) + ": bad filesize " + c[s]); continue; }
                if (!seen.add(c[u])) { dups++; continue; }
                rows.add(new Repo(c[u], c[n], bytes));
            }
        }
        if (dups > 0) err.println("Dropped " + dups + " duplicate githuburl(s)");
        if ("size".equals(sort)) rows.sort(Comparator.comparingLong(Repo::bytes).reversed());
        if ("name".equals(sort)) rows.sort(Comparator.comparing(r -> r.name().toLowerCase()));
        if (top >= 0 && rows.size() > top) rows = rows.subList(0, top);
        long total = 0;
        if (format.equals("csv")) out.println("githuburl,reponame,filesize");
        for (Repo r : rows) {
            total += r.bytes();
            out.println(format.equals("csv") ? r.url() + "," + r.name() + "," + r.bytes() : "[" + r.name() + "](" + r.url() + ")," + r.name() + "," + human(r.bytes()));
        }
        if (!format.equals("csv")) out.println("Processed " + rows.size() + " repos, total size " + human(total));
        return rows.isEmpty() ? 2 : 0;
    }

    static Long parse(String text) {
        String t = text.trim().toUpperCase();
        String unit = t.replaceAll("[0-9.\\s]", "");
        double v;
        try { v = Double.parseDouble(t.replaceAll("[A-Z\\s]", "")); } catch (NumberFormatException e) { return null; }
        long m = switch (unit) { case "" , "B" -> 1L; case "KB" -> 1024L; case "MB" -> 1L << 20; case "GB" -> 1L << 30; default -> -1L; };
        return m < 0 ? null : (long) (v * m);
    }

    static String human(double bytes) {
        if (bytes <= 0) return "0 B";
        String[] units = {"B", "KB", "MB", "GB", "TB"}; int i = 0;
        while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
        return i == 0 ? String.format("%.0f %s", bytes, units[i]) : String.format("%.2f %s", bytes, units[i]);
    }
}
