import { authenticate } from "../lib/apiKeys";
import { getDb } from "../lib/mongo";
import { currentRuleSet, publishRuleSet } from "../lib/ruleSets";
import { json } from "../routes";

const ADMIN_UIDS = (process.env.KRONYX_RULE_ADMINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** GET /api/rule-sets/:id — the published set, which each machine syncs into its SQLite cache. */
export async function getRuleSet(req: Request, id: string): Promise<Response> {
	const uid = await authenticate(req);
	if (!uid) return json({ error: "unauthorized" }, { status: 401 });
	const set = await currentRuleSet(await getDb(), id);
	if (!set) return json({ error: "not found" }, { status: 404 });
	return json(set);
}

/** PUT /api/rule-sets/:id — publish a new version. Restricted to KRONYX_RULE_ADMINS (comma-separated uids). */
export async function putRuleSet(req: Request, id: string): Promise<Response> {
	const uid = await authenticate(req);
	if (!uid) return json({ error: "unauthorized" }, { status: 401 });
	if (!ADMIN_UIDS.includes(uid)) return json({ error: "forbidden" }, { status: 403 });
	const body = await req.json().catch(() => undefined);
	if (body === undefined) return json({ error: "body must be a JSON rule set" }, { status: 400 });
	try {
		const published = await publishRuleSet(await getDb(), { ...(body as object), id }, uid);
		return json(published);
	} catch (err) {
		return json({ error: err instanceof Error ? err.message : String(err) }, { status: 409 });
	}
}
