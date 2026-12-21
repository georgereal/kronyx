/**
 * IDE side of the rule-set sync. It reaches the backend the same way the agents panel does: the web app
 * endpoint (kronyx.sync.endpoint, falling back to kronyx.api.endpoint) with the signed-in user's API key.
 * The set is pulled at most every SYNC_INTERVAL_MS, cached in the shared SQLite store, and the cache is the
 * run's source. A failed or unauthenticated pull keeps the cache; runs never wait longer than the fetch timeout.
 */
import type { Database } from "better-sqlite3";
import { httpRuleSetSource } from "../harness/rules/httpRuleSource";
import { cachedRuleSetSource, ensureRuleCacheSchema, syncRuleSets } from "../harness/rules/ruleCache";
import type { RuleSetSource } from "../harness/rules/ruleSet";

export const SYNC_INTERVAL_MS = 10 * 60 * 1000;

export interface RuleSyncTarget {
	baseUrl: string;
	token: string;
}

export function ideRuleSetSource(
	db: Database | undefined,
	target: () => Promise<RuleSyncTarget | undefined>,
	now: () => number = Date.now,
): RuleSetSource {
	let lastSync = 0;
	return {
		load: async () => {
			if (!db) return undefined;
			ensureRuleCacheSchema(db);
			if (now() - lastSync >= SYNC_INTERVAL_MS) {
				lastSync = now();
				const t = await target().catch(() => undefined);
				if (t) await syncRuleSets(db, httpRuleSetSource(t.baseUrl, t.token)).catch(() => undefined);
			}
			return cachedRuleSetSource(db).load();
		},
	};
}
