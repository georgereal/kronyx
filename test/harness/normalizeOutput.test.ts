import { describe, expect, it } from "vitest";
import { normalizeOutput } from "../../src/context/ingest/normalizeOutput";

const E = "\x1b";

describe("normalizeOutput", () => {
	it("passes clean text through unchanged", () => {
		const clean = "BUILD SUCCESS\n41 tests passed\nTotal time: 5.2s";
		expect(normalizeOutput(clean).text).toBe(clean);
	});

	it("strips ANSI color and cursor sequences", () => {
		const raw = `${E}[32mBUILD SUCCESS${E}[0m${E}[1K\nnext line`;
		const out = normalizeOutput(raw).text;
		expect(out).toContain("BUILD SUCCESS");
		expect(out).not.toContain(E);
		expect(out).toContain("next line");
	});

	it("collapses progress-bar carriage-return redraws to the final state", () => {
		const raw = "Downloading: 10%\rDownloading: 45%\rDownloading: 100%\nDone";
		const out = normalizeOutput(raw).text;
		expect(out).toBe("Downloading: 100%\nDone");
	});

	it("keeps the unoverwritten tail when an earlier segment was longer", () => {
		// "Progress: 100% complete" overwritten by shorter "Done" leaves the tail visible
		const raw = "Progress: 100% complete\rDone\n";
		const out = normalizeOutput(raw).text;
		expect(out.startsWith("Done")).toBe(true);
		expect(out).toContain("complete".slice(4)); // tail of the longer overwritten segment
	});

	it("preserves CRLF line endings as normal newlines — never treats them as redraws", () => {
		const raw = "line one\r\nline two\r\n";
		expect(normalizeOutput(raw).text).toBe("line one\nline two\n");
	});

	it("strips control characters but keeps newlines and tabs", () => {
		const raw = "a\x00b\x07c\td\x08e\nf";
		expect(normalizeOutput(raw).text).toBe("abc\td" + "e\nf");
	});

	it("collapses floods of consecutive identical lines", () => {
		const raw = ["start", ...Array(50).fill("Downloading dependency.jar"), "end"].join("\n");
		const out = normalizeOutput(raw).text;
		expect(out).toContain("Downloading dependency.jar");
		expect(out).toContain("[× 49 more identical lines]");
		expect(out).toContain("start");
		expect(out).toContain("end");
		expect(out.split("\n").length).toBeLessThan(8);
	});

	it("does not collapse duplicate pairs — only floods of three or more", () => {
		const raw = "same\nsame\nother";
		expect(normalizeOutput(raw).text).toBe(raw);
	});

	it("stubs binary output instead of flooding context with noise", () => {
		const raw = "PK\x03\x04" + "\ufffd".repeat(200) + "\x00\x01\x02binary class file bytes";
		const out = normalizeOutput(raw);
		expect(out.binary).toBe(true);
		expect(out.text).toContain("binary output");
		expect(out.text.length).toBeLessThan(80);
	});

	it("handles empty output", () => {
		expect(normalizeOutput("").text).toBe("");
	});

	it("handles a huge single line without mangling it", () => {
		const raw = "x".repeat(50000);
		expect(normalizeOutput(raw).text).toBe(raw);
	});

	it("reports pre and post char counts for measurement", () => {
		const raw = `${E}[32mcolored${E}[0m text`;
		const out = normalizeOutput(raw);
		expect(out.preChars).toBe(raw.length);
		expect(out.postChars).toBe(out.text.length);
		expect(out.postChars).toBeLessThan(out.preChars);
	});
});

describe("normalizeOutput frequent-lines (shell opt-in)", () => {
	it("collapses non-consecutive repeated diagnostic lines, keeping the first with a count", () => {
		// Measured shape: maven repeats "Unhandled exception type X" once per
		// failing test block — 71 repetitions in one qwen-run output, invisible
		// to consecutive-run dedup because each sits inside a unique test header.
		const err = "\tUnhandled exception type InvalidFormatException";
		const blocks = Array.from({ length: 6 }, (_, i) => `[ERROR]   ExcelReaderTest.testCase${i}:91 »  Unresolved compilation problems: \n${err}\n\tUnhandled exception type SAXException`).join("\n");
		const out = normalizeOutput(blocks, { frequentLines: true }).text;
		expect(out.match(/Unhandled exception type InvalidFormatException/g)?.length).toBe(1);
		expect(out).toContain("[× 6 occurrences in output]");
		// Unique per-test headers survive — they are the structure.
		expect(out).toContain("testCase0");
		expect(out).toContain("testCase5");
	});

	it("does not collapse without the opt-in (file contents stay verbatim)", () => {
		// Non-consecutive repetition — the existing consecutive-run dedup must
		// not fire either, isolating the frequent-lines pass as the only difference.
		const repeated = "    return null; // no value present here";
		const text = Array.from({ length: 6 }, (_, i) => `unique line number ${i}\n${repeated}`).join("\n");
		expect(normalizeOutput(text).text).toBe(text);
		expect(normalizeOutput(text, { frequentLines: true }).text).not.toBe(text);
	});

	it("exempts short structural lines even when frequent", () => {
		const text = Array.from({ length: 8 }, (_, i) => `line${i}\n};`).join("\n");
		const out = normalizeOutput(text, { frequentLines: true }).text;
		expect(out).toBe(text);
	});
});

describe("withStaleBuildFact", () => {
	it("flags Maven reusing IDE-compiled classes with baked-in errors, and nothing else", async () => {
		const { withStaleBuildFact } = await import("../../src/context/ingest/normalizeOutput");
		const stale = "[INFO] Nothing to compile - all classes are up to date.\njava.lang.Error: \nUnresolved compilation problems: \n\tThe method read(InputStream)";
		expect(withStaleBuildFact(stale)).toContain("mvn clean test");
		expect(withStaleBuildFact("Unresolved compilation problems: x")).toBe("Unresolved compilation problems: x");
		expect(withStaleBuildFact("BUILD SUCCESS")).toBe("BUILD SUCCESS");
	});
});
