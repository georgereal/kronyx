/**
 * Local SQLite cache of the published rule set (vscode-free: the caller passes an open database).
 *
 * Mongo holds the set that is published globally; each machine syncs it here so runs never wait on the
 * network to start, and keep working offline with the last set they synced. A sync only replaces the
 * cached set when the remote version is higher, so an old copy can never overwrite a newer one.
 */
import { parseRuleSet, ruleSetHash, type RuleSet, type RuleSetSource } from "./ruleSet";

/** The subset of better-sqlite3's Database the cache uses. */
export interface RuleCacheDb {
	exec(sql: string): unknown;
	prepare(sql: string): {
		run(...params: unknown[]): unknown;
		get(...params: unknown[]): unknown;
	};
}

export function ensureRuleCacheSchema(db: RuleCacheDb): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS rule_sets (
			id TEXT PRIMARY KEY,
			version INTEGER NOT NULL,
			hash TEXT NOT NULL,
			body TEXT NOT NULL,
			synced_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS rule_set_active (
			slot TEXT PRIMARY KEY,
			set_id TEXT NOT NULL
		);
	`);
}

export interface CachedRuleSet {
	set: RuleSet;
	hash: string;
	syncedAt: string;
}

/** Stores the set and marks it active. Refuses to replace a newer cached version with an older one. */
export function cacheRuleSet(db: RuleCacheDb, set: RuleSet, now: Date = new Date()): "stored" | "kept-newer" {
	const current = db.prepare("SELECT version FROM rule_sets WHERE id = ?").get(set.id) as { version: number } | undefined;
	if (current && current.version > set.version) return "kept-newer";
	db.prepare(
		"INSERT INTO rule_sets (id, version, hash, body, synced_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version, hash = excluded.hash, body = excluded.body, synced_at = excluded.synced_at",
	).run(set.id, set.version, ruleSetHash(set), JSON.stringify(set), now.toISOString());
	db.prepare("INSERT INTO rule_set_active (slot, set_id) VALUES ('active', ?) ON CONFLICT(slot) DO UPDATE SET set_id = excluded.set_id").run(set.id);
	return "stored";
}

/** The active cached set, or undefined when nothing has been synced yet. */
export function readActiveRuleSet(db: RuleCacheDb): CachedRuleSet | undefined {
	const active = db.prepare("SELECT set_id FROM rule_set_active WHERE slot = 'active'").get() as { set_id: string } | undefined;
	if (!active) return undefined;
	const row = db.prepare("SELECT body, hash, synced_at FROM rule_sets WHERE id = ?").get(active.set_id) as { body: string; hash: string; synced_at: string } | undefined;
	if (!row) return undefined;
	const set = parseRuleSet(JSON.parse(row.body));
	return { set, hash: row.hash, syncedAt: row.synced_at };
}

/** Pulls the remote set and caches it. A remote that is unreachable or invalid leaves the cache as it was. */
export async function syncRuleSets(db: RuleCacheDb, remote: RuleSetSource, now: Date = new Date()): Promise<"stored" | "kept-newer" | "unchanged" | "no-remote"> {
	const set = await remote.load();
	if (!set) return "no-remote";
	const before = readActiveRuleSet(db);
	if (before && before.set.id === set.id && before.set.version === set.version && before.hash === ruleSetHash(set)) return "unchanged";
	return cacheRuleSet(db, set, now);
}

/** A RuleSetSource that reads the cache only (what runs use when offline). */
export function cachedRuleSetSource(db: RuleCacheDb): RuleSetSource {
	return { load: async () => readActiveRuleSet(db)?.set };
}
