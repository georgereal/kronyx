package com.threadestimator;

import java.io.BufferedReader;
import java.io.FileReader;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

public class CsvReader {

    public static void readCsv(String filePath) throws IOException {
        List<String[]> rows = readAllRows(filePath);
        if (rows.isEmpty()) {
            return;
        }

        // Parse header (case-insensitive match to Config column names)
        String[] headers = rows.get(0);
        int githuburlIdx = -1, reponameIdx = -1, filesizeIdx = -1;
        for (int i = 0; i < headers.length; i++) {
            String h = headers[i].trim().toLowerCase();
            if (h.equals(Config.COL_GITHUB_URL)) githuburlIdx = i;
            else if (h.equals(Config.COL_REPO_NAME)) reponameIdx = i;
            else if (h.equals(Config.COL_FILE_SIZE)) filesizeIdx = i;
        }

        if (githuburlIdx == -1 || reponameIdx == -1 || filesizeIdx == -1) {
            System.err.println("Header columns not found. Please check the CSV file.");
            return;
        }

        // Process data rows
        for (int i = 1; i < rows.size(); i++) {
            String[] row = rows.get(i);
            if (row.length < 3) continue;

            String githuburl = trim(row[githuburlIdx]);
            String reponame = trim(row[reponameIdx]);
            String filesize = trim(row[filesizeIdx]);

            if (githuburl.isBlank() || reponame.isBlank()) continue;

            // Parse filesize using the same logic as ExcelReader
            double size = parseFileSize(filesize);
            String formattedSize = formatFilesize(size);

            System.out.printf("[%s](%s),%s,%s\n", reponame, githuburl, reponame, formattedSize);
        }
    }

    private static String trim(String s) {
        return s == null ? "" : s.trim();
    }

    private static double parseFileSize(String text) {
        if (text == null || text.isEmpty()) return 0.0;
        String upper = text.toUpperCase();
        double value;
        try {
            // Extract numeric part and optional suffix
            String numPart = text.replaceAll("[A-Za-z\\s]", "");
            if (numPart.isEmpty()) return 0.0;
            value = Double.parseDouble(numPart);
        } catch (NumberFormatException e) {
            return 0.0;
        }
        switch (upper.replaceAll("[0-9.]", "").replaceAll("[\\s]", "")) {
            case "KB": return value * 1024;
            case "MB": return value * 1024 * 1024;
            case "GB": return value * 1024 * 1024 * 1024;
            default:   return value; // assume bytes
        }
    }

    private static String formatFilesize(double bytes) {
        if (bytes <= 0) return "0 B";
        final String[] units = {"B", "KB", "MB", "GB", "TB"};
        int unitIndex = 0;
        double size = bytes;
        while (size >= 1024 && unitIndex < units.length - 1) {
            size /= 1024;
            unitIndex++;
        }
        if (unitIndex == 0) {
            return String.format("%.0f %s", size, units[unitIndex]);
        }
        return String.format("%.2f %s", size, units[unitIndex]);
    }

    private static List<String[]> readAllRows(String filePath) throws IOException {
        List<String[]> rows = new ArrayList<>();
        try (BufferedReader br = new BufferedReader(new FileReader(filePath))) {
            String line;
            while ((line = br.readLine()) != null) {
                rows.add(splitCsvLine(line));
            }
        }
        return rows;
    }

    private static String[] splitCsvLine(String line) {
        List<String> fields = new ArrayList<>();
        StringBuilder current = new StringBuilder();
        boolean inQuotes = false;
        for (int i = 0; i < line.length(); i++) {
            char c = line.charAt(i);
            if (c == '"') {
                inQuotes = !inQuotes;
            } else if (c == ',' && !inQuotes) {
                fields.add(current.toString());
                current = new StringBuilder();
            } else {
                current.append(c);
            }
        }
        fields.add(current.toString());
        return fields.toArray(new String[0]);
    }
}