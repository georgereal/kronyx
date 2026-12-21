export type Handler = (req: Request, params: Record<string, string>) => Promise<Response> | Response;

export interface Route {
	method: string;
	pattern: string;
	handler: Handler;
	regex: RegExp;
	keys: string[];
	match(pathname: string): Record<string, string> | null;
}

export function json(body: unknown, init: ResponseInit = {}): Response {
	const headers = new Headers(init.headers);
	if (!headers.has("content-type")) headers.set("content-type", "application/json");
	return new Response(JSON.stringify(body), { ...init, headers });
}

function compile(method: string, pattern: string, handler: Handler): Route {
	const keys: string[] = [];
	const regex = new RegExp(
		"^" +
			pattern
				.split("/")
				.map((seg) => {
					if (seg.startsWith(":")) {
						keys.push(seg.slice(1));
						return "([^/]+)";
					}
					return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				})
				.join("/") +
			"/?$",
	);
	return {
		method,
		pattern,
		handler,
		regex,
		keys,
		match(pathname) {
			const m = regex.exec(pathname);
			if (!m) return null;
			const params: Record<string, string> = {};
			keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
			return params;
		},
	};
}

export function makeRoutes(defs: [method: string, pattern: string, handler: Handler][]): Route[] {
	return defs.map(([m, p, h]) => compile(m, p, h));
}

import * as core from "./handlers/core";
import * as gh from "./handlers/github";
import * as jobsH from "./handlers/jobs";
import * as runsH from "./handlers/runs";
import * as sess from "./handlers/sessions";
import * as misc from "./handlers/misc";
import * as tmpl from "./handlers/templates";
import * as mem from "./handlers/memories";
import * as modelsH from "./handlers/models";
import * as ruleSetsH from "./handlers/ruleSets";
import * as wh from "./handlers/webhooks";
import * as toolsH from "./handlers/tools";

export const routes: Route[] = makeRoutes([
	["GET", "/api/me", core.me],
	["POST", "/api/keys", core.createKey],
	["GET", "/api/keys", core.listKeys],
	["DELETE", "/api/keys", core.deleteKey],
	["GET", "/api/settings", core.getSettings],
	["PUT", "/api/settings", core.putSettings],
	["GET", "/api/usage", core.usage],
	["GET", "/api/compactions", core.compactions],
	["GET", "/api/compactions/:runId/:seq", core.compactionDetail],
	["GET", "/api/memory", core.memory],
	["POST", "/api/memories", mem.createMemory],
	["PATCH", "/api/memories/:id", mem.updateMemory],
	["DELETE", "/api/memories/:id", mem.deleteMemory],
	["POST", "/api/memories/import", mem.importMemories],
	["POST", "/api/memories/recall", mem.recallMemories],
	["GET", "/api/memories/export", mem.exportMemories],
	["GET", "/api/models/pricing", modelsH.modelPricing],
	["POST", "/api/models/test", modelsH.testProvider],
	["GET", "/api/ide", core.ide],
	["POST", "/api/ingest", core.ingest],
	["GET", "/api/github/repos", gh.repos],
	["GET", "/api/github/branches", gh.branches],
	["GET", "/api/github/prs", gh.prs],
	["GET", "/api/github/tree", gh.tree],
	["GET", "/api/tools/stats", toolsH.toolStats],
	["POST", "/api/github/token", gh.token],
	["POST", "/api/github/create-repo", gh.createRepo],
	["POST", "/api/github/resolve", gh.resolve],
	["GET", "/api/github/callback", gh.callback],
	["POST", "/api/github/link", gh.link],
	["GET", "/api/jobs", jobsH.listJobs],
	["POST", "/api/jobs/:id/requeue", jobsH.requeueJob],
	["GET", "/api/harness-analytics", runsH.harnessAnalytics],
	["GET", "/api/runs", runsH.listRuns],
	["GET", "/api/runs/:id/report", runsH.runReport],
	["GET", "/api/runs/:id", runsH.getRun],
	["POST", "/api/runs/:id/stop", runsH.stopRun],
	["POST", "/api/runs/:id/resume", runsH.resumeRun],
	["POST", "/api/runs/:id/compact", runsH.compactRun],
	["POST", "/api/runs/:id/permissions/:permId", runsH.decidePermission],
	["GET", "/api/sandboxes", runsH.listSandboxes],
	["GET", "/api/sandboxes/:id", runsH.getSandbox],
	["DELETE", "/api/sandboxes/:id", runsH.deleteSandbox],
	["POST", "/api/sandboxes/:id/pause", runsH.pauseSandbox],
	["POST", "/api/sandboxes/:id/resume", runsH.resumeSandbox],
	["POST", "/api/sandboxes/:id/snapshot", runsH.snapshotSandbox],
	["GET", "/api/templates", tmpl.listTemplates],
	["POST", "/api/templates/bake", tmpl.bakeTemplate],
	["POST", "/api/templates/scan", tmpl.scanTemplate],
	["POST", "/api/templates/build", tmpl.buildTemplate],
	["POST", "/api/templates/map", tmpl.mapTemplate],
	["DELETE", "/api/templates/:name", tmpl.deleteTemplate],
	["GET", "/api/sessions", sess.listSessions],
	["POST", "/api/sessions", sess.createSession],
	["GET", "/api/sessions/:id", sess.getSession],
	["DELETE", "/api/sessions/:id", sess.deleteSession],
	["GET", "/api/sessions/:id/usage", sess.sessionUsage],
	["POST", "/api/sessions/:id/messages", sess.postMessage],
	["POST", "/api/sessions/:id/clear", sess.clearSession],
	["GET", "/api/sessions/:id/events", sess.sessionEvents],
	["POST", "/api/sessions/:id/plans/:slug/push", sess.pushPlan],
	["POST", "/api/sessions/:id/pr", sess.openSessionPr],
	["POST", "/api/sessions/:id/preflight", sess.preflight],
	["POST", "/api/attachments", misc.attachments],
	["GET", "/api/models", misc.models],
	["GET", "/api/rule-sets/:id", (req, p) => ruleSetsH.getRuleSet(req, p.id!)],
	["PUT", "/api/rule-sets/:id", (req, p) => ruleSetsH.putRuleSet(req, p.id!)],
	["GET", "/api/plans/:id", misc.getPlan],
	["GET", "/api/cron/janitor", misc.janitor],
	["GET", "/api/mcp", misc.mcp],
	["POST", "/api/mcp", misc.mcp],
	["POST", "/api/webhook-rules", wh.createRule],
	["GET", "/api/webhook-rules", wh.listRules],
	["DELETE", "/api/webhook-rules/:id", wh.deleteRule],
	["POST", "/api/webhooks/github", wh.githubWebhook],
	["POST", "/api/webhooks/:ruleId", wh.fireRule],
]);
