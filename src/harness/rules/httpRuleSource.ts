/**
 * Pulls the published rule set from the Kronyx backend (vscode-free). baseUrl is the host the web app
 * proxies (the same base the agents panel uses); the path is /api/rule-sets/:id. Any failure — offline, timeout,
 * unauthorized, invalid body — yields undefined, so the caller keeps its cached set.
 */
import { parseRuleSet, type RuleSet, type RuleSetSource } from "./ruleSet";

export function httpRuleSetSource(
	baseUrl: string,
	token: string,
	id = "default",
	timeoutMs = 3000,
	fetchImpl: typeof fetch = fetch,
	/** Why a pull gave no set: "HTTP 401", "HTTP 404" (not published), "timeout", … (the caller logs it). */
	report: (reason: string) => void = () => {},
): RuleSetSource {
	return {
		load: async (): Promise<RuleSet | undefined> => {
			try {
				const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/api/rule-sets/${encodeURIComponent(id)}`, {
					headers: { Authorization: `Bearer ${token}` },
					signal: AbortSignal.timeout(timeoutMs),
				});
				if (!res.ok) {
					report(`HTTP ${res.status}`);
					return undefined;
				}
				return parseRuleSet(await res.json());
			} catch (err) {
				report(err instanceof Error ? err.message : String(err));
				return undefined;
			}
		},
	};
}
