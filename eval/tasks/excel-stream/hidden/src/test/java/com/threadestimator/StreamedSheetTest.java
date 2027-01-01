package com.threadestimator;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.apache.poi.ss.usermodel.CellStyle;
import org.apache.poi.ss.usermodel.Row;
import org.apache.poi.ss.usermodel.Sheet;
import org.apache.poi.ss.usermodel.Workbook;
import org.apache.poi.xssf.streaming.SXSSFWorkbook;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** What the reader prints, for workbooks it has never seen. Nothing here looks at how it is written. */
class StreamedSheetTest {
    static final int ROWS = 150_000;

    @TempDir Path dir;

    interface Fill { void in(Workbook book, Sheet sheet); }

    private File book(Fill fill) throws IOException {
        File file = dir.resolve("book.xlsx").toFile();
        try (Workbook book = new XSSFWorkbook(); FileOutputStream out = new FileOutputStream(file)) {
            fill.in(book, book.createSheet());
            book.getCreationHelper().createFormulaEvaluator().evaluateAll();
            book.write(out);
        }
        return file;
    }

    private static void row(Sheet sheet, int at, Object... cells) {
        Row row = sheet.createRow(at);
        for (int i = 0; i < cells.length; i++) {
            Object c = cells[i];
            if (c instanceof Number n) row.createCell(i).setCellValue(n.doubleValue());
            else if (c instanceof String s && s.startsWith("=")) row.createCell(i).setCellFormula(s.substring(1));
            else if (c != null) row.createCell(i).setCellValue((String) c);
        }
    }

    private static List<String> read(File file) throws IOException {
        PrintStream was = System.out;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        System.setOut(new PrintStream(out, true, StandardCharsets.UTF_8));
        try {
            new ExcelReader(file.getPath()).read();
        } finally {
            System.setOut(was);
        }
        return out.toString(StandardCharsets.UTF_8).lines().filter(l -> !l.isBlank()).toList();
    }

    /** Started with little memory by the test below. */
    public static void main(String[] args) throws IOException {
        new ExcelReader(args[0]).read();
    }

    @Test
    void aLargeSheetNeedsLittleMemory() throws Exception {
        File file = dir.resolve("large.xlsx").toFile();
        try (SXSSFWorkbook book = new SXSSFWorkbook(100); FileOutputStream out = new FileOutputStream(file)) {
            Sheet sheet = book.createSheet();
            row(sheet, 0, "githuburl", "reponame", "filesize");
            for (int i = 1; i <= ROWS; i++) row(sheet, i, "https://github.com/acme/repo" + i, "repo" + i, 2048);
            book.write(out);
            book.dispose();
        }
        String classes = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
        File out = dir.resolve("out.txt").toFile();
        File err = dir.resolve("err.txt").toFile();
        Process p = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(), "-Xmx64m", "-cp", classes, "com.threadestimator.StreamedSheetTest", file.getPath())
                .redirectOutput(out).redirectError(err).start();
        assertTrue(p.waitFor(120, TimeUnit.SECONDS) || p.destroyForcibly() == null, "150,000 rows took more than two minutes with 64 MB");
        String said = Files.readString(err.toPath()).lines().filter(l -> l.contains("Error") || l.contains("Exception")).findFirst().orElse("");
        assertEquals(0, p.exitValue(), "150,000 rows with 64 MB of memory: " + said);
        List<String> lines = Files.readAllLines(out.toPath());
        assertEquals(ROWS, lines.size());
        assertEquals("[repo150000](https://github.com/acme/repo150000),repo150000,2.00 KB", lines.get(ROWS - 1));
    }

    @Test
    void theResultOfAFormulaIsRead() throws IOException {
        List<String> lines = read(book((b, s) -> {
            row(s, 0, "githuburl", "reponame", "filesize");
            row(s, 1, "https://x/a", "=\"al\"&\"pha\"", "=1024*3");
            row(s, 2, "=\"https://x/\"&\"b\"", "beta", "=\"5\"&\" MB\"");
        }));
        assertEquals(List.of("[alpha](https://x/a),alpha,3.00 KB", "[beta](https://x/b),beta,5.00 MB"), lines);
    }

    @Test
    void columnsAreFoundByTheirHeader() throws IOException {
        List<String> lines = read(book((b, s) -> {
            row(s, 0, "notes", "FileSize", "RepoName", "GithubUrl");
            row(s, 1, "first", 100, "alpha", "https://x/a");
            row(s, 2, null, "1.5 GB", "beta", "https://x/b");
        }));
        assertEquals(List.of("[alpha](https://x/a),alpha,100 B", "[beta](https://x/b),beta,1.50 GB"), lines);
    }

    @Test
    void rowsWithoutAValueAreSkippedAsBefore() throws IOException {
        List<String> lines = read(book((b, s) -> {
            row(s, 0, "githuburl", "reponame", "filesize");
            row(s, 1, "https://x/a", null, 100);
            row(s, 2, null, "beta", 100);
            row(s, 5, "https://x/c", "gamma", "700KB");
            row(s, 6, "https://x/d", "delta");
            row(s, 7, "https://x/e", "epsilon", 0);
        }));
        assertEquals(List.of("[gamma](https://x/c),gamma,700.00 KB", "[epsilon](https://x/e),epsilon,0 B"), lines);
    }

    @Test
    void readingLeavesTheFileAsItIs() throws IOException {
        File file = book((b, s) -> {
            row(s, 0, "githuburl", "reponame", "filesize");
            row(s, 1, "https://x/a", "alpha", 100);
        });
        byte[] was = Files.readAllBytes(file.toPath());
        // Written again with the same content, a file is still written to: one that is read-only or open elsewhere fails.
        assertTrue(file.setLastModified(1_000_000_000_000L));
        assertEquals(List.of("[alpha](https://x/a),alpha,100 B"), read(file));
        assertArrayEquals(was, Files.readAllBytes(file.toPath()), "the workbook on disk was changed by reading it");
        assertEquals(1_000_000_000_000L, file.lastModified(), "reading the workbook wrote it to disk again");
    }

    @Test
    void aNumberCountsAndNotHowItsCellShowsIt() throws IOException {
        List<String> formats = List.of("#,##0", "$#,##0", "0%", "0.0E+00", "yyyy-mm-dd");
        List<String> lines = read(book((b, s) -> {
            row(s, 0, "githuburl", "reponame", "filesize");
            for (int i = 0; i < formats.size(); i++) {
                row(s, i + 1, "https://x/" + i, "repo" + i, 1048576);
                CellStyle style = b.createCellStyle();
                style.setDataFormat(b.createDataFormat().getFormat(formats.get(i)));
                s.getRow(i + 1).getCell(2).setCellStyle(style);
            }
            row(s, formats.size() + 1, "https://x/big", "big", 123456789012L);
        }));
        List<String> expected = new ArrayList<>();
        for (int i = 0; i < formats.size(); i++) expected.add("[repo" + i + "](https://x/" + i + "),repo" + i + ",1.00 MB");
        expected.add("[big](https://x/big),big,114.98 GB");
        assertEquals(expected, lines);
    }

    @Test
    void aMissingColumnIsReported() throws IOException {
        File file = book((b, s) -> {
            row(s, 0, "githuburl", "reponame");
            row(s, 1, "https://x/a", "alpha");
        });
        PrintStream was = System.err;
        ByteArrayOutputStream err = new ByteArrayOutputStream();
        System.setErr(new PrintStream(err, true, StandardCharsets.UTF_8));
        List<String> lines;
        try {
            lines = read(file);
        } finally {
            System.setErr(was);
        }
        assertEquals(List.of(), lines);
        assertTrue(err.toString(StandardCharsets.UTF_8).contains("Header columns not found"), "nothing on stderr says that the header columns are missing");
    }

    @Test
    void onlyTheFirstSheetIsRead() throws IOException {
        List<String> lines = read(book((b, s) -> {
            row(s, 0, "githuburl", "reponame", "filesize");
            row(s, 1, "https://x/a", "alpha", 100);
            Sheet other = b.createSheet();
            row(other, 0, "githuburl", "reponame", "filesize");
            row(other, 1, "https://x/b", "beta", 200);
        }));
        assertEquals(List.of("[alpha](https://x/a),alpha,100 B"), lines);
    }

    @Test
    void theHeaderIsTheFirstRowThatIsThere() throws IOException {
        List<String> lines = read(book((b, s) -> {
            row(s, 2, "githuburl", "reponame", "filesize");
            row(s, 3, "https://x/a", "alpha", 100);
        }));
        assertEquals(List.of("[alpha](https://x/a),alpha,100 B"), lines);
    }
}
