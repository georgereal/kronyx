/** CLI for eval/ruleSetCheck.ts: `node scripts/check-rule-set.mjs` (exit 0 = current, 1 = drift, 2 = cannot check). */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { checkRuleSet } from "./ruleSetCheck";

function envValue(name: string): string | undefined {
	for (const file of [".env.eval", ".env"]) {
		try {
			for (const line of readFileSync(path.join(process.cwd(), file), "utf8").split("\n")) {
				const m = new RegExp(`^\\s*${name}\\s*=\\s*(.*?)\\s*$`).exec(line);
				if (m && m[1]) return m[1].replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim() || undefined;
			}
		} catch {
			/* file absent */
		}
	}
	return undefined;
}

const baseUrl = process.env.KRONYX_RULES_URL ?? "http://localhost:3000";
const token = process.env.KRONYX_RULES_TOKEN ?? envValue("KRONYX_RULES_TOKEN");
if (!token) {
	console.error("[rule-set] no KRONYX_RULES_TOKEN in .env.eval: cannot compare with the published set.");
	process.exit(2);
}
try {
	const v = await checkRuleSet({ file: path.join(process.cwd(), "rules", "default.json"), baseUrl, token });
	const pub = v.published ? `v${v.published.version} ${v.published.hash}` : "none";
	if (v.ok) {
		console.log(`[rule-set] current: rules/default.json v${v.local.version} ${v.local.hash} = published ${pub}`);
		process.exit(0);
	}
	console.error(`[rule-set] DRIFT: rules/default.json v${v.local.version} ${v.local.hash}; published ${pub}`);
	for (const p of v.problems) console.error(`[rule-set]   - ${p}`);
	process.exit(1);
} catch (err) {
	console.error(`[rule-set] cannot check: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(2);
}
