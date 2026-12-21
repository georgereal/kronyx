/**
 * Coarse failure classification for run-failed events. Drives the UI's
 * friendly failure card and the Retry affordance — `retryable` means a
 * continue job on the same transcript has a reasonable shot (the resume
 * path sanitizes dangling tool calls before reseeding).
 */
export type RunErrorKind =
	| "missing_tool_results"
	| "sandbox_death"
	| "rate_limit"
	| "context_overflow"
	| "provider_refusal"
	| "provider_quota"
	| "auth"
	| "network"
	| "no_such_tool"
	| "stopped"
	| "unknown";

export function classifyRunError(message: string): { errorKind: RunErrorKind; retryable: boolean } {
	const m = message.toLowerCase();
	if (/tool results? (are|is) missing for tool calls?/.test(m)) return { errorKind: "missing_tool_results", retryable: true };
	if (/tried to call unavailable tool|no such tool/.test(m)) return { errorKind: "no_such_tool", retryable: false };
	if (/sandbox|e2b|\bvm\b/.test(m) && /(died|dead|lost|stopped responding|unresponsive)/.test(m))
		return { errorKind: "sandbox_death", retryable: true };
	if (/rate.?limit|\b429\b|too many requests|quota|throttl/.test(m)) return { errorKind: "rate_limit", retryable: true };
	if (/context (length|window|overflow)|maximum context|too many tokens|prompt is too long|exceeds.*(token|context)/.test(m))
		return { errorKind: "context_overflow", retryable: true };
	// The provider's own moderation refused the prompt. Retrying the same prompt
	// gets the same refusal, so this is terminal and reported as a provider refusal.
	if (/flagged as potentially violating|usage polic|content.?policy|moderation/.test(m)) return { errorKind: "provider_refusal", retryable: false };
	// HTTP 402 has two variants. In-flight exhaustion is concurrency on the key: it
	// clears when in-flight requests settle (Retry-After), so it is a retryable rate limit.
	if (/in_flight_budget|in-flight/.test(m)) return { errorKind: "rate_limit", retryable: true };
	// Per-request budget: the output reservation exceeds what the key may spend on one
	// call. Retrying the same request gets the same refusal, so it is terminal.
	if (/\b402\b|exceed your available credits|insufficient (credits|balance)|payment required|weight_exceeds_budget/.test(m)) return { errorKind: "provider_quota", retryable: false };
	if (/unauthorized|\b401\b|\b403\b|invalid api key|authentication|permission denied/.test(m))
		return { errorKind: "auth", retryable: false };
	// Transport died before/while a response arrived — the request never
	// committed server-side, so re-sending is safe (undici TypeError "fetch
	// failed" wraps the socket error on err.cause.code).
	// Upstream stalls surface as stream errors from the gateway, not socket errors
	// (measured 2026-12-16: OpenRouter "Upstream idle timeout exceeded" on turn 39
	// failed a healthy run outright). Nothing committed — the call is safe to resend.
	if (/fetch failed|econnreset|etimedout|eai_again|enotfound|epipe|und_err_socket|socket hang up|terminated|network error|networkerror|idle timeout|upstream (connect )?(error|timeout)|gateway time-?out|\b50[234]\b|service unavailable|bad gateway/.test(m))
		return { errorKind: "network", retryable: true };
	if (/stopped by user|aborted/.test(m)) return { errorKind: "stopped", retryable: false };
	return { errorKind: "unknown", retryable: false };
}
