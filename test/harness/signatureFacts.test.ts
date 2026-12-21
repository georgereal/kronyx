import { describe, expect, it } from "vitest";
import { javaDeclarations, signatureFacts } from "../../src/context/ingest/signatureFacts";

const CSV_READER = `package com.x;
import java.io.IOException;
public class CSVReader {
    private final String filePath;
    public CSVReader(String filePath) {
        this.filePath = filePath;
    }
    public void read()
            throws IOException {
        String line = reader.readLine();
        if (line == null) return;
        process(line);
    }
    private void process(String line) { System.out.println(line); }
}`;

const EXCEL_TEST = `package com.x;
class ExcelReaderTest {
    @Test
    void readsRows() throws IOException {
        String out = captureStdout(() -> {
            try { new ExcelReader(path).read(); } catch (IOException e) { throw new RuntimeException(e); }
        });
    }
    private static String captureStdout(Runnable runnable) {
        runnable.run();
        return "";
    }
}`;

describe("signature facts", () => {
	it("joins multi-line signatures with their throws clause and skips calls and private production methods", () => {
		const decls = javaDeclarations(CSV_READER.split("\n"));
		expect(decls.map((d) => d.text)).toEqual(["public CSVReader(String filePath)", "public void read() throws IOException", "private void process(String line)"]);
		const text = signatureFacts([{ path: "src/main/java/com/x/CSVReader.java", lines: CSV_READER.split("\n") }])!;
		expect(text).toContain("public void read() throws IOException");
		expect(text).not.toContain("process(");
		expect(text).not.toContain("readLine");
	});

	it("lists test helpers (never @Test methods), marks private ones, and states the checked-exception rule", () => {
		const text = signatureFacts([
			{ path: "src/main/java/com/x/CSVReader.java", lines: CSV_READER.split("\n") },
			{ path: "src/test/java/com/x/ExcelReaderTest.java", lines: EXCEL_TEST.split("\n") },
		])!;
		expect(text).toContain("private static String captureStdout(Runnable runnable)  [private to ExcelReaderTest");
		expect(text).not.toContain("readsRows");
		expect(text).toContain("Java rule: ExcelReaderTest.captureStdout takes a Runnable");
		expect(text).toContain("CSVReader.read() throws IOException");
	});

	it("says nothing without Java sources, and no rule without a checked exception", () => {
		expect(signatureFacts([{ path: "a.ts", lines: ["export function f() {}"] }])).toBeUndefined();
		const text = signatureFacts([{ path: "src/test/java/T.java", lines: EXCEL_TEST.split("\n") }])!;
		expect(text).not.toContain("Java rule");
	});
});
