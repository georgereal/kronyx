#!/usr/bin/env node
// Publishes a steering rule set to the Kronyx backend (Mongo is the source of truth).
// Usage: KRONYX_RULES_TOKEN=<admin api key> node scripts/publish-rule-set.mjs <file.json> --url=<web app host>
// The backend accepts the publish only from KRONYX_RULE_ADMINS and only when the version rises.
import { readFileSync } from "node:fs";

const file = process.argv[2];
const urlArg = process.argv.find((a) => a.startsWith("--url="))?.slice("--url=".length);
const baseUrl = (urlArg ?? process.env.KRONYX_RULES_URL ?? "").replace(/\/+$/, "");
const token = process.env.KRONYX_RULES_TOKEN;
if (!file || !baseUrl || !token) {
	console.error("usage: KRONYX_RULES_TOKEN=… node scripts/publish-rule-set.mjs <file.json> --url=<web app host>");
	process.exit(2);
}
const set = JSON.parse(readFileSync(file, "utf8"));
const res = await fetch(`${baseUrl}/api/rule-sets/${encodeURIComponent(set.id)}`, {
	method: "PUT",
	headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
	body: JSON.stringify(set),
});
const body = await res.text();
if (!res.ok) {
	console.error(`publish failed (${res.status}): ${body}`);
	process.exit(1);
}
console.log(`published ${set.id} v${set.version}`);
