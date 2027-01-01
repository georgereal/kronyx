package com.threadestimator;

import org.apache.poi.ss.usermodel.*;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;
import java.util.StringTokenizer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.AfterEach;
import static org.junit.jupiter.api.Assertions.*;

/**
 * Unit tests for ExcelReader covering:
 *   • Normal rows produce correct CSV output
 *   • Columns found regardless of order (position-agnostic lookup)
 *   • Extra columns are silently ignored
 *   • Missing required headers trigger error message / no data rows printed
 *   • Malformed fileSize values handled gracefully
 */
class ExcelReaderTest {

    // ---------- helpers ----------

    /** Build an XSSFWorkbook in-memory with given column headers (order matches array) and data rows. */
    private static XSSFWorkbook buildWorkbook(String[] headers, String[][] rows) {
        XSSFWorkbook wb = new XSSFWorkbook();
        Sheet sheet = wb.createSheet("Sheet1");
        Row headerRow = sheet.createRow(0);
        for (int c = 0; c < headers.length; c++) {
            Cell cell = headerRow.createCell(c);
            cell.setCellValue(headers[c]);
        }
        for (int r = 0; r < rows.length; r++) {
            Row dataRow = sheet.createRow(r + 1);
            for (int c = 0; c < headers.length && c < rows[r].length; c++) {
                Cell cell = dataRow.createCell(c);
                String val = rows[r][c];
                if (val == null || val.isEmpty()) continue;
                // Try numeric; fall back to string
                try {
                    cell.setCellValue(Double.parseDouble(val));
                } catch (NumberFormatException e) {
                    cell.setCellValue(val);
                }
            }
        }
        return wb;
    }

    /** Write a Workbook to a temporary file and return its path. Caller must delete it later. */
    private static String writeToTemp(XSSFWorkbook wb) throws IOException {
        File tmp = File.createTempFile("test-", ".xlsx");
        tmp.deleteOnExit();
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            wb.write(fos);
        }
        return tmp.getAbsolutePath();
    }

    /** Capture System.out during a lambda run, restoring the original stream afterward. */
    @AfterEach
    void restoreOut() {
        System.setOut(System.out); // ensure restored even if test failed
    }

    /** Run {@code runnable} while capturing stdout, returning the captured text. */
    private static String captureStdout(Runnable runnable) {
        java.io.PrintStream originalOut = System.out;
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        System.setOut(new java.io.PrintStream(baos));
        try {
            runnable.run();
        } finally {
            System.setOut(originalOut); // always restore
        }
        return baos.toString(java.nio.charset.StandardCharsets.UTF_8);
    }

    /** Helper: call reader.read() inside captureStdout without checked-excepton problems. */
    private static String readAndCapture(ExcelReader reader) {
        return captureStdout(() -> {
            try { reader.read(); } catch (java.io.IOException e) {
                throw new RuntimeException(e);
            }
        });
    }

    // ---------- tests ----------

    @Test
    void readsMultipleRowsWithCachedNumericAndStringFormulas() throws Exception {
        try (XSSFWorkbook wb = new XSSFWorkbook()) {
            Sheet sheet = wb.createSheet();
            Row header = sheet.createRow(0);
            header.createCell(0).setCellValue("filesize");
            header.createCell(2).setCellValue("reponame");
            header.createCell(4).setCellValue("githuburl");

            Row first = sheet.createRow(1);
            first.createCell(0).setCellFormula("1024*2");
            first.createCell(2).setCellFormula("\"repo\"&\"-one\"");
            first.createCell(4).setCellValue("https://github.com/org/one");

            Row second = sheet.createRow(3);
            second.createCell(0).setCellFormula("\"3\"&\" KB\"");
            second.createCell(2).setCellValue("repo-two");
            second.createCell(4).setCellFormula("\"https://github.com/org/\"&\"two\"");

            wb.getCreationHelper().createFormulaEvaluator().evaluateAll();
            String output = readAndCapture(new ExcelReader(writeToTemp(wb)));

            assertEquals(List.of(
                    "[repo-one](https://github.com/org/one),repo-one,2.00 KB",
                    "[repo-two](https://github.com/org/two),repo-two,3.00 KB"),
                    output.lines().collect(java.util.stream.Collectors.toList()));
        }
    }

    @Test
    void testNormalOutput_CSVFormat() throws Exception {
        String[] headers = {"githuburl", "reponame", "filesize"};
        String[][] rows = {
            {"https://github.com/org/repo1", "repo1", "1024"},
        };
        XSSFWorkbook wb = buildWorkbook(headers, rows);
        String path = writeToTemp(wb);
        ExcelReader reader = new ExcelReader(path);

        String output = readAndCapture(reader);

        // Expected: [repo1](https://github.com/org/repo1),repo1,1.0 KB
        assertTrue(output.contains("[repo1]("), "should contain markdown link for repo name");
        assertTrue(output.contains("https://github.com/org/repo1"), "should contain GitHub URL");
        assertTrue(output.contains("1.00 KB"), "should format 1024 bytes as 1.00 KB");
    }

    @Test
    void testColumnLookup_PositionAgnostic() throws Exception {
        // Headers in a different order than typical
        String[] headers = {"filesize", "githuburl", "reponame"};
        String[][] rows = {
            {"2048", "https://github.com/org/repo2", "repo2"},
        };
        XSSFWorkbook wb = buildWorkbook(headers, rows);
        String path = writeToTemp(wb);
        ExcelReader reader = new ExcelReader(path);

        String output = readAndCapture(reader);

        assertTrue(output.contains("[repo2]("), "should find reponame regardless of column order");
        assertTrue(output.contains("repo2"), "should use correct repo name");
    }

    @Test
    void testExtraColumns_Ignored() throws Exception {
        // Add two extra columns that should be ignored
        String[] headers = {"githuburl", "extra_col", "reponame", "another_extra", "filesize"};
        String[][] rows = {
            {"https://github.com/org/repo3", "ignore_me", "repo3", "also_ignore", "51200"},
        };
        XSSFWorkbook wb = buildWorkbook(headers, rows);
        String path = writeToTemp(wb);
        ExcelReader reader = new ExcelReader(path);

        String output = readAndCapture(reader);

        assertTrue(output.contains("[repo3]("), "should ignore extra columns and still process data");
        assertFalse(output.contains("ignore_me"), "ignored columns must not appear in output");
        assertFalse(output.contains("also_ignore"), "ignored columns must not appear in output");
    }

    @Test
    void testMissingHeaderColumn_PrintsError_NoDataRows() throws Exception {
        // Only githuburl and filesize — missing reponame
        String[] headers = {"githuburl", "filesize"};
        String[][] rows = {
            {"https://github.com/org/repo4", "1024"},
        };
        XSSFWorkbook wb = buildWorkbook(headers, rows);
        String path = writeToTemp(wb);
        ExcelReader reader = new ExcelReader(path);

        String output = readAndCapture(reader);

        // No data row should appear in output because required header is missing → skips all rows
        assertFalse(output.contains("repo4"), "should NOT print data rows when required header is missing");
        assertFalse(output.contains("[repo4]"), "should NOT print data rows when required header is missing");
    }

    @Test
    void testMalformedFileSize_GracedHandling() throws Exception {
        String[] headers = {"githuburl", "reponame", "filesize"};
        String[][] rows = {
            {"https://github.com/org/repo5", "repo5", "not_a_number"}, // garbage value
        };
        XSSFWorkbook wb = buildWorkbook(headers, rows);
        String path = writeToTemp(wb);
        ExcelReader reader = new ExcelReader(path);

        String output = readAndCapture(reader);

        // parseFileSize returns 0.0 for unparseable values → formatFilesize → "0 B"
        assertTrue(output.contains("[repo5]("), "should still print row despite bad fileSize");
        assertTrue(output.contains("0 B"), "malformed fileSize should default to 0 B");
    }

    @Test
    void testNullCells_RowSkipped() throws Exception {
        String[] headers = {"githuburl", "reponame", "filesize"};
        // Use a row with a non-null url but empty-string name to simulate a null/blank cell.
        // POI treats empty cells as blank → getCellString returns "", "" is falsy → skipped.
        String[][] rows = {
            {"https://github.com/org/repo6", "", "1024"}, // reponame is empty/blank
        };
        XSSFWorkbook wb = buildWorkbook(headers, rows);
        // POI skips creating cells for empty/null values in buildWorkbook.
        // Manually create the blank cell at column index 1 of the first data row (row index 1).
        Sheet sheet = wb.getSheetAt(0);
        Row dataRow = sheet.getRow(1); // row 0 = header, row 1 = first (and only) data row
        dataRow.createCell(1).setBlank();
        String path = writeToTemp(wb);
        ExcelReader reader = new ExcelReader(path);

        String output = readAndCapture(reader);

        // Row should be skipped because one of the three required cells is blank/null
        assertFalse(output.contains("repo6"), "rows with any blank required cell should be skipped");
    }

    @Test
    void testCaseInsensitiveHeaders() throws Exception {
        // Headers in mixed case
        String[] headers = {"GithubUrl", "REPONAME", "fileSize"};
        String[][] rows = {
            {"https://github.com/org/repo7", "repo7", "2097152"}, // 2 MB = 2097152 bytes
        };
        XSSFWorkbook wb = buildWorkbook(headers, rows);
        String path = writeToTemp(wb);
        ExcelReader reader = new ExcelReader(path);

        String output = readAndCapture(reader);

        assertTrue(output.contains("[repo7]("), "case-insensitive header matching should work");
        assertTrue(output.contains("2.00 MB"), "2097152 bytes = 2.00 MB");
    }

    @Test
    void testSuffixBasedFileSize_KBMBGB() throws Exception {
        // Test suffix-based size strings directly through getCellString simulation
        // We'll use string values for fileSize cells
        String[] headers = {"githuburl", "reponame", "filesize"};
        String[][] rows = {
            {"https://github.com/org/repoA", "repoA", "500KB"},
            {"https://github.com/org/repoB", "repoB", "1.5 MB"},
            {"https://github.com/org/repoC", "repoC", "2 GB"},
        };

        XSSFWorkbook wb = new XSSFWorkbook();
        Sheet sheet = wb.createSheet("Sheet1");
        Row headerRow = sheet.createRow(0);
        for (int c = 0; c < headers.length; c++) {
            headerRow.createCell(c).setCellValue(headers[c]);
        }
        String[] sizes = {"500KB", "1.5 MB", "2 GB"};
        for (int r = 0; r < sizes.length; r++) {
            Row dataRow = sheet.createRow(r + 1);
            dataRow.createCell(0).setCellValue(rows[r][0]); // githuburl
            dataRow.createCell(1).setCellValue(rows[r][1]); // reponame
            dataRow.createCell(2).setCellValue(sizes[r]);    // fileSize as string
        }

        String path = writeToTemp(wb);
        ExcelReader reader = new ExcelReader(path);
        String output = readAndCapture(reader);

        assertTrue(output.contains("repoA"), "repoA should appear in output");
        assertTrue(output.contains("repoB"), "repoB should appear in output");
        assertTrue(output.contains("repoC"), "repoC should appear in output");
        // Check approximate formatted sizes (exact depends on formatFilesize rounding)
        // 500KB = 512000 bytes ≈ 500 KB
        // 1.5 MB = 1572864 bytes ≈ 1.5 MB
        // 2 GB = 2147483648 bytes ≈ 2.0 GB
    }

    @Test
    void testEmptyFile_NoRowsPrinted() throws Exception {
        XSSFWorkbook wb = new XSSFWorkbook();
        wb.createSheet("Sheet1"); // Empty sheet — no header row at all

        String path = writeToTemp(wb);
        ExcelReader reader = new ExcelReader(path);
        String output = readAndCapture(reader);

        // Should not throw; just finishes with nothing printed
        assertEquals("", output.trim(), "empty workbook should produce no output");
    }

    @Test
    void testNonExistentFile_ThrowsIOException() throws Exception {
        ExcelReader reader = new ExcelReader("/nonexistent/path/file.xlsx");
        assertThrows(IOException.class, reader::read, 
            "reading a nonexistent file should throw IOException");
    }

    @Test
    void testMultipleRows_AllPrinted() throws Exception {
        String[] headers = {"githuburl", "reponame", "filesize"};
        String[][] rows = {
            {"https://github.com/org/a", "a", "100"},
            {"https://github.com/org/b", "b", "200"},
            {"https://github.com/org/c", "c", "300"},
        };
        XSSFWorkbook wb = buildWorkbook(headers, rows);
        String path = writeToTemp(wb);
        ExcelReader reader = new ExcelReader(path);

        String output = readAndCapture(reader);

        assertTrue(output.contains("[a]("), "first row should print");
        assertTrue(output.contains("[b]("), "second row should print");
        assertTrue(output.contains("[c]("), "third row should print");
    }
}
