/**
 * Rule-set currency check (docs/rule-sets.md). The file rules/default.json and the set the backend publishes must agree:
 * the same version and the same content hash. Evals run on the published set, so a file that drifted from it, or was
 * bumped and never published, would make a run's rules differ from the file the team reads.
 *
 * Pure: the caller supplies the file, the backend answer and (optionally) the fetch. eval/ruleSetCheckCli.ts is the CLI.
 */
import { readFileSync } from "node:fs";
import { parseRuleSet, ruleSetHash, type RuleSet } from "../src/harness/rules/ruleSet";

export interface RuleSetVerdict {
	ok: boolean;
	local: { version: number; hash: string };
	published?: { version: number; hash: string; publishedAt?: string };
	/** One line per problem, each saying what to do. Empty when ok. */
	problems: string[];
}

/** The verdict for a local set against the published one (or none). Pure: no I/O. */
export function compareRuleSets(local: RuleSet, published: { version: number; hash: string; publishedAt?: string } | undefined): RuleSetVerdict {
	const localInfo = { version: local.version, hash: ruleSetHash(local) };
	const problems: string[] = [];
	if (!published) {
		problems.push(`no rule set "${local.id}" is published on the backend. Publish v${local.version} (docs/rule-sets.md, step 4).`);
		return { ok: false, local: localInfo, problems };
	}
	if (published.version > localInfo.version) {
		problems.push(`the published set is v${published.version} and rules/default.json is v${localInfo.version}: the file is behind. Pull the published set into the file or bump the file and publish.`);
	} else if (published.version === localInfo.version && published.hash !== localInfo.hash) {
		problems.push(`rules/default.json is v${localInfo.version} with hash ${localInfo.hash}, but the published v${published.version} has ${published.hash}: the content changed without a version bump. Bump the version and publish (docs/rule-sets.md, steps 2 and 4).`);
	} else if (published.version < localInfo.version) {
		problems.push(`rules/default.json is v${localInfo.version} but only v${published.version} is published: publish v${localInfo.version} (docs/rule-sets.md, step 4).`);
	}
	return { ok: problems.length === 0, local: localInfo, published, problems };
}

/** Reads the local file, asks the backend for the published set and compares them. `fetchImpl` is injectable. */
export async function checkRuleSet(opts: { file: string; baseUrl: string; token: string; fetchImpl?: typeof fetch }): Promise<RuleSetVerdict> {
	const local = parseRuleSet(JSON.parse(readFileSync(opts.file, "utf8")));
	const doFetch = opts.fetchImpl ?? fetch;
	const res = await doFetch(`${opts.baseUrl.replace(/\/+$/, "")}/api/rule-sets/${encodeURIComponent(local.id)}`, {
		headers: { Authorization: `Bearer ${opts.token}` },
		signal: AbortSignal.timeout(5000),
	});
	if (res.status === 404) return compareRuleSets(local, undefined);
	if (!res.ok) {
		return { ok: false, local: { version: local.version, hash: ruleSetHash(local) }, problems: [`the backend answered HTTP ${res.status} for the rule set: the eval's key is not valid for it (401 = not a Kronyx key; 403 = not allowed). Use a valid key in .env.eval (KRONYX_RULES_TOKEN).`] };
	}
	const body = (await res.json()) as { version: number; hash: string; publishedAt?: string };
	return compareRuleSets(local, body);
}
