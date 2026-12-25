import { describe, expect, it } from "vitest";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";

const base = { providerId: "__wf_provider__", modelId: "__wf_model__", autonomy: "l0-supervised" as const, autonomySource: "run" as const };

describe("working-files cap follows the model's window", () => {
	it("keeps the tier's four-file cap for a small window", () => {
		const b = resolveBehaviorProfile({ ...base, contextWindow: 32_000 });
		expect(b.workingFiles).toEqual({ maxFiles: 4, maxChars: 40_000, maxFileChars: 25_000 });
	});

	it("lifts the cap for a window that holds the whole working set", () => {
		const b = resolveBehaviorProfile({ ...base, contextWindow: 524_288 });
		expect(b.workingFiles?.maxFiles).toBe(24);
		expect(b.workingFiles?.maxChars).toBe(200_000);
		expect(b.workingFiles?.maxFileChars).toBe(60_000);
	});
});
