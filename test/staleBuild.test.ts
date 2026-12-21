import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { purgeIdeStubClasses } from "../src/tools/staleBuild";

describe("purgeIdeStubClasses", () => {
	it("removes only class files carrying the ECJ stub marker", () => {
		const root = mkdtempSync(path.join(tmpdir(), "stale-"));
		const tc = path.join(root, "target", "test-classes", "a");
		mkdirSync(tc, { recursive: true });
		writeFileSync(path.join(tc, "Stub.class"), Buffer.concat([Buffer.from([0xca, 0xfe, 0xba, 0xbe]), Buffer.from("java/lang/Error Unresolved compilation problems: x")]));
		writeFileSync(path.join(tc, "Good.class"), Buffer.from([0xca, 0xfe, 0xba, 0xbe, 1, 2, 3]));
		writeFileSync(path.join(root, "target", "notes.txt"), "Unresolved compilation problem");
		const removed = purgeIdeStubClasses(root);
		expect(removed).toEqual([path.join("target", "test-classes", "a", "Stub.class")]);
		expect(existsSync(path.join(tc, "Good.class"))).toBe(true);
		expect(existsSync(path.join(root, "target", "notes.txt"))).toBe(true);
	});
	it("is a no-op without build output", () => {
		expect(purgeIdeStubClasses(mkdtempSync(path.join(tmpdir(), "stale-")))).toEqual([]);
	});
});
