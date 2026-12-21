/**
 * Model-facing redaction — the last step before tool output enters context.
 * Masks values the host knows are secrets (MCP/env/settings values) and
 * high-confidence credential shapes. vscode-free.
 */

const MIN_KNOWN_LENGTH = 8;
const MASK = "[redacted]";

const SHAPES: RegExp[] = [
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
	/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
	/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
	/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b/g,
	/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
	/\bAIza[0-9A-Za-z_-]{35}\b/g,
	/\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g,
	/\blin_api_[A-Za-z0-9]{30,}\b/g,
	/\bntn_[A-Za-z0-9]{30,}\b/g,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];

/** Replace known secret values and credential-shaped strings with a fixed mask. */
export function redactForModel(text: string, known: Iterable<string> = []): string {
	let out = text;
	// Longest first so a value that contains a shorter secret is masked whole.
	const values = [...new Set(known)].filter((v) => v.length >= MIN_KNOWN_LENGTH).sort((a, b) => b.length - a.length);
	for (const v of values) if (out.includes(v)) out = out.split(v).join(MASK);
	for (const re of SHAPES) out = out.replace(re, MASK);
	return out;
}

const SECRET_KEY = /^(api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|secret|password|authorization|auth)$/i;

/**
 * Recursively redact credential carriers from artifacts intended for durable
 * eval/report output. This is deliberately broader than model-facing redaction:
 * a field explicitly named apiKey/password/token is sensitive even when the
 * value does not match a provider's documented key shape. Object identity is
 * not preserved; the result is a redacted deep copy.
 */
export function redactArtifact<T>(value: T, knownSecrets: Iterable<string> = []): T {
	const known = [...knownSecrets];
	const walk = (v: unknown, key?: string): unknown => {
		if (typeof v === "string") return key && SECRET_KEY.test(key) ? MASK : redactForModel(v, known);
		if (Array.isArray(v)) return v.map((x) => walk(x));
		if (v && typeof v === "object") {
			return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, k)]));
		}
		return v;
	};
	return walk(value) as T;
}

/** Human-readable secret findings in an artifact, for regression scans. */
export function artifactSecretFindings(value: unknown, knownSecrets: Iterable<string> = [], path = "$"): string[] {
	const known = [...new Set(knownSecrets)].filter((v) => v.length >= MIN_KNOWN_LENGTH);
	const findings: string[] = [];
	const walk = (v: unknown, at: string, key?: string): void => {
		if (typeof v === "string") {
			if (key && SECRET_KEY.test(key) && v && v !== MASK) findings.push(`${at}: secret-bearing field ${key}`);
			if (known.some((secret) => v.includes(secret))) findings.push(`${at}: known secret value`);
			if (redactForModel(v) !== v) findings.push(`${at}: credential-shaped string`);
			return;
		}
		if (Array.isArray(v)) {
			v.forEach((x, i) => walk(x, `${at}[${i}]`));
			return;
		}
		if (v && typeof v === "object") {
			for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, `${at}.${k}`, k);
		}
	};
	walk(value, path);
	return [...new Set(findings)];
}
