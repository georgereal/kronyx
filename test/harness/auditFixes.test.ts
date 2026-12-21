import { describe, expect, it } from "vitest";
import { NO_PROGRESS_NOTE_TURNS, NO_PROGRESS_PAUSE_TURNS, researchRelevant } from "../../src/harness/core/loop";

describe("research relevance (r22 audit)", () => {
	it("a bare exception class is never the failing subject", () => {
		const facts = "java.io.IOException: mark/reset not supported. Wrap the stream in a BufferedInputStream.";
		expect(researchRelevant(facts, "java.io.IOException")).toBe(false);
	});

	it("an excerpt about the failing method is relevant", () => {
		const facts = "Runnable.run() declares no checked exceptions; wrap the call or use Callable.";
		expect(researchRelevant(facts, "Runnable.run")).toBe(true);
	});

	it("an excerpt that does not name the subject is not relevant", () => {
		expect(researchRelevant("Unrelated page about spreadsheets.", "CsvReader.read")).toBe(false);
	});
});

describe("no-progress thresholds (r22 audit)", () => {
	it("notes after 4 idle turns and still pauses after 30", () => {
		expect(NO_PROGRESS_NOTE_TURNS).toBe(4);
		expect(NO_PROGRESS_PAUSE_TURNS).toBe(30);
	});
});
