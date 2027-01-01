/** Which models the stress test (eval/stress.ts) has not measured yet: their runs would work on a guessed setting. */
import { readFileSync } from "node:fs";

const bare = (id) => id.toLowerCase().split("/").pop();
export function unmeasured(models, levels = JSON.parse(readFileSync("src/harness/behaviors/modelLevels.json", "utf8")).models) {
	const known = new Set(Object.keys(levels).map(bare));
	return [...new Set(models)].filter((m) => !known.has(bare(m)));
}
