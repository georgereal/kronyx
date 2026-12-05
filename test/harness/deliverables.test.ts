import { describe, expect, it } from "vitest";
import { unmetRequirements } from "../../src/harness/report/deliverables";

const startFiles = {
	"src/main/java/com/threadestimator/Config.java": `public final class Config { public static final String DEFAULT_INPUT = "x"; }`,
	"src/main/java/com/threadestimator/ThreadEstimatorService.java": `class ThreadEstimatorService { static final long MIN_TIME_PER_THREAD_MS = 1000; static final double BYTES_PER_SECOND_SEQ = 5; }`,
	"src/main/java/com/threadestimator/ThreadEstimator.java": `/* --max-threads N */`,
	"src/main/java/com/threadestimator/api/EstimateController.java": `class EstimateController { }`,
};

describe("deliverable checks (acceptance for the requested change)", () => {
	it("reports every tunable as unmet at the run-start state (the solar run)", () => {
		const unmet = unmetRequirements(startFiles);
		expect(unmet).toEqual(expect.arrayContaining([
			"Config declares the min-time-per-thread tunable",
			"Config declares the bytes-per-second tunable",
			"the CLI exposes a flag for the tunables",
			"the JSON request accepts the tunables",
		]));
	});

	it("is satisfied when Config, CLI and JSON all carry the tunables", () => {
		const done = {
			"src/main/java/com/threadestimator/Config.java": `public final class Config { public final long minTimePerThreadMs; public final double bytesPerSecondSeq; public final double scale; public final int coresDivisor; }`,
			"src/main/java/com/threadestimator/ThreadEstimator.java": `if (a.equals("--min-time")) {} if (a.equals("--bytes-per-sec")) {} if (a.equals("--scale")) {} if (a.equals("--cores-div")) {}`,
			"src/main/java/com/threadestimator/api/EstimateController.java": `Integer minTime = node.get("minTime"); Double scale = node.get("scale"); int cores = node.get("coresDivisor");`,
		};
		expect(unmetRequirements(done)).toEqual([]);
	});

	it("a Config with the fields but no CLI flag still reports the CLI gap", () => {
		const partial = {
			"src/main/java/com/threadestimator/Config.java": `class Config { long minTimePerThreadMs; double bytesPerSecondSeq; double scale; int coresDivisor; }`,
		};
		expect(unmetRequirements(partial)).toContain("the CLI exposes a flag for the tunables");
	});
});
