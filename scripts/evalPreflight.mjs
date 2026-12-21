// Preflight for IDE evals: refuses to start unless the web app and the backend answer.
// The IDE reaches the backend only through the web app (kronyx.sync.endpoint, the same base UsageSync
// uploads to and the rule-set pull reads from), and the web app proxies /api/* to BACKEND_URL. A run
// with either one down measures a harness that cannot sync or pull rules, so it is not a valid run.
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";

const DEFAULT_WEB = "http://localhost:3000";
const DEFAULT_BACKEND = "http://localhost:4000";

/** The web endpoint the devhost IDE uses: its profile setting, else the extension default. */
export function devhostWebEndpoint(root = process.cwd()) {
	const file = path.join(root, ".devhost", "user-data", "User", "settings.json");
	if (!existsSync(file)) return DEFAULT_WEB;
	try {
		const value = JSON.parse(readFileSync(file, "utf8"))["kronyx.sync.endpoint"];
		return typeof value === "string" && value !== "" ? value.replace(/\/+$/, "") : DEFAULT_WEB;
	} catch {
		return DEFAULT_WEB;
	}
}

/** Probes one service. A 401 from the rule-set route means the request reached the backend's auth layer. */
async function probe(label, url) {
	try {
		const res = await fetch(`${url}/api/rule-sets/default`, { signal: AbortSignal.timeout(4000) });
		if (res.status === 401) return { label, ok: true };
		return { label, ok: false, detail: `HTTP ${res.status} at ${url}` };
	} catch (err) {
		return { label, ok: false, detail: `no answer at ${url} (${err instanceof Error ? err.message : err})` };
	}
}

export async function preflight({ root = process.cwd(), web = devhostWebEndpoint(root), backend = process.env.BACKEND_URL ?? DEFAULT_BACKEND } = {}) {
	const results = await Promise.all([probe("web app", web), probe("backend", backend.replace(/\/+$/, ""))]);
	const down = results.filter((r) => !r.ok);
	if (down.length === 0) {
		console.log(`[preflight] web app ${web} and backend ${backend} are up`);
		return true;
	}
	for (const r of down) console.error(`[preflight] ${r.label} is down: ${r.detail}`);
	console.error("[preflight] start the backend (cd backend && node --env-file=.env dist/index.js) and the web app (cd web && npm run dev), then rerun.");
	return false;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	process.exit((await preflight()) ? 0 : 3);
}
