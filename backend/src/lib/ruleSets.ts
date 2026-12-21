/**
 * Steering rule sets in Mongo (`rule_sets`): the source of truth that every machine syncs from.
 * A publish must raise the version, so an older file can never replace a newer set.
 */
import type { Db } from "mongodb";
import { parseRuleSet, ruleSetHash, type RuleSet, type RuleSetSource } from "../../../src/harness/rules/ruleSet";

export interface PublishedRuleSet extends RuleSet {
	hash: string;
	publishedAt: string;
	publishedBy: string;
}

export async function currentRuleSet(db: Db, id = "default"): Promise<PublishedRuleSet | undefined> {
	const doc = await db.collection<PublishedRuleSet & { _id: string }>("rule_sets").findOne({ _id: id });
	if (!doc) return undefined;
	const { _id: _ignored, ...rest } = doc;
	void _ignored;
	return rest;
}

/** Publishes a new version. Throws when the version does not rise above the stored one. */
export async function publishRuleSet(db: Db, input: unknown, publishedBy: string, now: Date = new Date()): Promise<PublishedRuleSet> {
	const set = parseRuleSet(input);
	const current = await currentRuleSet(db, set.id);
	if (current && set.version <= current.version) {
		throw new Error(`rule set ${set.id} is at version ${current.version}; publish version ${current.version + 1} or higher`);
	}
	const published: PublishedRuleSet = { ...set, hash: ruleSetHash(set), publishedAt: now.toISOString(), publishedBy };
	await db.collection("rule_sets").replaceOne({ _id: set.id } as never, { _id: set.id, ...published } as never, { upsert: true });
	return published;
}

/** The cloud worker's source: the published set straight from Mongo. */
export function mongoRuleSetSource(db: Db, id = "default"): RuleSetSource {
	return { load: () => currentRuleSet(db, id) };
}
