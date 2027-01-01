package com.threadestimator;

import java.io.IOException;
import java.util.Locale;
import java.util.Map;

public class ExcelReader {
    private final String filePath;

    public ExcelReader(String filePath) {
        this.filePath = filePath;
    }

    private static String getCellString(Object cell) {
        return cell == null ? "" : cell.toString().trim();
    }

    /** Parse bytes (numeric), KB/MB/GB suffixed strings, or plain numbers. */
    private static double parseFileSize(Object cell) {
        if (cell instanceof Double) return (Double) cell;
        String text = getCellString(cell);
        if (text.isEmpty()) return 0.0;
        String upper = text.toUpperCase(Locale.ROOT);
        double value;
        try {
            value = Double.parseDouble(text.replaceAll("[A-Za-z\\s]", ""));
        } catch (NumberFormatException e) {
            return 0.0;
        }
        switch (upper.replaceAll("[0-9.]", "").replaceAll("[\\s]", "")) {
            case "KB": return value * 1024;
            case "MB": return value * 1024 * 1024;
            case "GB": return value * 1024 * 1024 * 1024;
            default:   return value;
        }
    }

    /** Format a file size in bytes to a human-readable string (B, KB, MB, GB). */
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

    public void read() throws IOException {
        XlsxRows.readFirstSheet(filePath, new RepositoryRows()::accept);
    }

    private static final class RepositoryRows {
        private int githuburlIdx = -1, reponameIdx = -1, filesizeIdx = -1;
        private boolean headerParsed;
        private boolean missingHeaderReported;

        void accept(Map<Integer, Object> row) {
            if (!headerParsed) {
                for (Map.Entry<Integer, Object> cell : row.entrySet()) {
                    if (!(cell.getValue() instanceof String)) continue;
                    String value = ((String) cell.getValue()).toLowerCase(Locale.ROOT);
                    if (value.equals(Config.COL_GITHUB_URL)) githuburlIdx = cell.getKey();
                    if (value.equals(Config.COL_REPO_NAME)) reponameIdx = cell.getKey();
                    if (value.equals(Config.COL_FILE_SIZE)) filesizeIdx = cell.getKey();
                }
                headerParsed = true;
                return;
            }
            if (githuburlIdx == -1 || reponameIdx == -1 || filesizeIdx == -1) {
                if (!missingHeaderReported) {
                    System.err.println("Header columns not found. Please check the Excel file.");
                    missingHeaderReported = true;
                }
                return;
            }
            Object githuburlCell = row.get(githuburlIdx);
            Object reponameCell = row.get(reponameIdx);
            Object filesizeCell = row.get(filesizeIdx);
            if (githuburlCell == null || reponameCell == null || filesizeCell == null) return;

            String githuburl = getCellString(githuburlCell);
            String reponame = getCellString(reponameCell);
            if (githuburl.isBlank() || reponame.isBlank()) return;

            System.out.printf("[%s](%s),%s,%s\n", reponame, githuburl, reponame,
                    formatFilesize(parseFileSize(filesizeCell)));
        }
    }
}
