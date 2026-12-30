/** Host declarations only. No model-provided command, URL, selector or SQL is executed here. */
import { isDeepStrictEqual } from "node:util";

export type Domain = "values" | "api" | "browser" | "database";
export type Verdict = "met" | "unmet" | "open";
export type Rule =
	| { kind: "equal"; expected: unknown }
	| { kind: "count" | "limit"; expected: number }
	| { kind: "unique" | "ascending" | "roundTrip" | "idempotent" };
export interface IndependentCheck {
	/** Opaque, non-secret labels provisioned by the host. */
	id: string;
	requirement: string;
	scope: string;
	domain: Domain;
	/** Host contract for one exact invocation. It can supersede only model
	 * proposals, never a request literal or a harness-derived assertion. */
	invocation?: { command: string; expectedOutput: readonly string[]; exitCode: number };
	/** Recompute when the fixture, contract, target or environment changes. */
	revision(): string;
	/** A field path refers to a captured observation, never to a workspace object. */
	assertions: readonly { field: string; rule: Rule }[];
}
export type Capture =
	| { domain: "values"; value: unknown }
	| { domain: "api"; status: number; headers: Record<string, string>; body: unknown; state?: unknown }
	| { domain: "browser"; accessible: unknown; destination: string; afterReload: unknown }
	| { domain: "database"; before: unknown; rows: unknown; constraintRejected: boolean; rolledBack: boolean };
export interface IndependentHost {
	checks: readonly IndependentCheck[];
	timeoutMs?: number;
	/** Host snapshot of pre-run tests explicitly covering this requirement.
	 * Never persisted with observations or taken from the plan. */
	trustedTests?: readonly { requirement: string; file: string; name: string; source: string }[];
	/** Bind each id to a pre-authorized, isolated fixture. The host owns setup,
	 * cancellation and cleanup, including when collection fails. */
	providers: Partial<Record<Domain, (id: string, scope: string, signal: AbortSignal) => Promise<Capture>>>;
}
export interface Observation {
	id: string;
	requirement: string;
	scope: string;
	domain: Domain;
	revision: string;
	status: Verdict;
	reason: string;
}
function fieldOf(value: unknown, path: string): unknown {
	for (const key of path.split(".")) {
		if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
		value = (value as Record<string, unknown>)[key];
	}
	return value;
}
export function satisfies(value: unknown, rule: Rule): boolean {
	if (value === undefined) return false;
	if (rule.kind === "equal") return isDeepStrictEqual(value, rule.expected);
	if (!Array.isArray(value)) return false;
	switch (rule.kind) {
		case "count": return value.length === rule.expected;
		case "limit": return value.length <= rule.expected;
		case "unique": return value.every((x, i) => !value.slice(0, i).some(y => isDeepStrictEqual(x, y)));
		case "ascending": return value.every((x, i) => (typeof x === "string" || Number.isFinite(x)) && (!i || (typeof x === typeof value[i - 1] && value[i - 1] <= x)));
		case "roundTrip":
		case "idempotent": return value.length === 2 && value[0] !== undefined && isDeepStrictEqual(value[0], value[1]);
	}
}

/** Missing fixture metadata cannot authorize a cached pass. */
export function revisionOf(check: IndependentCheck): string {
	try { return check.revision(); } catch { return ""; }
}

/** Persist the assertion index and result only. Payloads and exception messages
 * can contain credentials, personal information or full database rows. */
export async function observe(host: IndependentHost, check: IndependentCheck, signal: AbortSignal): Promise<Observation> {
	const { id, requirement, domain, scope } = check;
	const revision = revisionOf(check);
	const result = (status: Verdict, reason: string): Observation => ({ id, requirement, domain, scope, revision, status, reason });
	const provider = host.providers[domain];
	if (!provider || !check.assertions.length || !revision || signal.aborted) return result("open", "No authorized observation available");
	try {
		const timeout = AbortSignal.timeout(host.timeoutMs ?? 30_000);
		const cancellation = AbortSignal.any([signal, timeout]);
		let rejectObservation!: () => void;
		const unavailable = new Promise<never>((_, reject) => { rejectObservation = () => reject(new Error("Observation cancelled")); });
		cancellation.addEventListener("abort", rejectObservation, { once: true });
		let actual: Capture;
		try {
			actual = await Promise.race([provider(id, scope, cancellation), unavailable]);
		} finally {
			cancellation.removeEventListener("abort", rejectObservation);
		}
		if (actual.domain !== domain || revision !== revisionOf(check) || signal.aborted) return result("open", "Observation stale or unavailable");
		for (const [i, assertion] of check.assertions.entries()) {
			if (!satisfies(fieldOf(actual, assertion.field), assertion.rule)) return result("unmet", `Assertion ${i + 1} (${assertion.rule.kind}) failed`);
		}
		return result("met", `All ${check.assertions.length} independent assertions passed`);
	} catch {
		return result("open", "Observation unavailable or cleanup failed");
	}
}

type Stored = Observation & { seq: number };
type Records = Readonly<Record<string, Stored>>;
export function currentObservation(record: Stored | undefined, check: IndependentCheck, lastEdit: number): record is Stored {
	return !!record && record.seq > lastEdit && record.requirement === check.requirement && record.id === check.id
		&& record.scope === check.scope && record.domain === check.domain && !!record.revision && record.revision === revisionOf(check);
}

/** Freshness is checked at judgment time too. On resume the host may have lost
 * a capability, changed targets or loaded a new fixture for the same task. */
export function independentVerdicts(host: IndependentHost | undefined, records: Records, requirement: string, lastEdit: number) {
	const declared = host?.checks.filter(c => c.requirement === requirement) ?? [];
	const verdicts: { status: Verdict; reason: string; exitCode?: number }[] = [];
	for (const c of declared) {
		const prior = Object.hasOwn(records, c.id) ? records[c.id] : undefined;
		const unique = host?.checks.filter(x => x.id === c.id).length === 1;
		if (!unique || !host?.providers[c.domain] || !currentObservation(prior, c, lastEdit)) {
			verdicts.push({ status: "open", reason: `Independent check ${c.id} needs fresh evidence` });
			continue;
		}
		// An independent exit proof must assert the exact numeric program
		// status on a named invocation. An HTTP status or cleanup result is unrelated.
		const exit = c.invocation?.exitCode;
		const observed = prior.status === "met" && c.domain === "values" && exit !== undefined && !!c.invocation?.command
			&& c.assertions.some(a => a.field === "value.exitCode" && a.rule.kind === "equal" && a.rule.expected === exit);
		verdicts.push({ status: prior.status, reason: `${c.domain} ${c.id}: ${prior.reason}`, ...(observed ? { exitCode: exit } : {}) });
	}
	if (Object.values(records).some(o => o.requirement === requirement && !declared.some(c => c.id === o.id))) {
		verdicts.push({ status: "open", reason: "Independent verification capability unavailable on resume" });
	}
	return verdicts;
}
