import "./scripts/workspace.mjs";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Many tests start a real Java or count large contexts; on a busy machine 5 s measured the load, not the code.
		testTimeout: 60_000,
		maxWorkers: 4,
		exclude: ["**/node_modules/**", "**/dist/**", "eval/results/**", "eval/projects/**", "eval/stress/**", "eval/faults/**", "results/**", ".devhost/**"],
	},
});
