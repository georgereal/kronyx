#!/usr/bin/env node
/** Render exact captured provider exchanges from an eval session.jsonl into
 *  per-call HTML/JSON files. Usage:
 *    node scripts/eval-wire-report.mjs <session.jsonl|run-result-dir>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const arg = process.argv[2];
if (!arg) {
	console.error("usage: node scripts/eval-wire-report.mjs <session.jsonl|run-result-dir>");
	process.exit(2);
}
const sessionPath = arg.endsWith("session.jsonl") ? arg : path.join(arg, "session.jsonl");
if (!existsSync(sessionPath)) {
	console.error(`missing ${sessionPath}`);
	process.exit(2);
}
const resultDir = path.dirname(sessionPath);
const outDir = path.join(resultDir, "wire");
mkdirSync(outDir, { recursive: true });

const events = readFileSync(sessionPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const wires = events.filter((e) => e.type === "model.wire").sort((a, b) => a.seq - b.seq);
if (!wires.length) {
	console.error(`no model.wire events in ${sessionPath}`);
	process.exit(1);
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pretty = (v) => JSON.stringify(v, null, 2);
const slug = (s) => String(s || "main").replace(/[^a-z0-9_-]+/gi, "-").toLowerCase();
const toolNames = (e) => (e.toolCalls ?? []).map((c) => c.name).join(", ");
const usageOf = (e) => {
	const u = e.usage ?? e.wire?.response?.usage;
	if (!u) return "";
	const input = u.inputTokens ?? u.input_tokens ?? u.prompt_tokens;
	const output = u.outputTokens ?? u.output_tokens ?? u.completion_tokens;
	return input === undefined ? "" : `${input} in / ${output ?? "?"} out`;
};

const rows = [];
wires.forEach((e, i) => {
	const n = String(i + 1).padStart(3, "0");
	const purpose = e.purpose || "main";
	const base = `${n}-turn-${String(e.turn).padStart(2, "0")}-${slug(purpose)}-seq-${e.seq}`;
	const requestFile = `${base}-request.json`;
	const responseFile = `${base}-response.json`;
	const pageFile = `${base}.html`;
	writeFileSync(path.join(outDir, requestFile), pretty(e.wire.request) + "\n");
	writeFileSync(path.join(outDir, responseFile), pretty(e.wire.response ?? null) + "\n");
	const prev = i ? rows[i - 1].pageFile : undefined;
	const next = undefined; // filled after the row exists; nav uses index when absent
	rows.push({ e, n, purpose, base, requestFile, responseFile, pageFile, prev });
});

for (let i = 0; i < rows.length; i++) {
	const row = rows[i];
	const e = row.e;
	const nextPage = rows[i + 1]?.pageFile;
	const prevPage = rows[i - 1]?.pageFile;
	const responseMode = e.wire.responseMode === "terminal" ? "terminal response object (not SSE deltas)" : "reconstructed final chat completion";
	const requestPretty = esc(pretty(e.wire.request));
	const responsePretty = esc(pretty(e.wire.response ?? null));
	const html = `<!doctype html><meta charset="utf-8"><title>wire ${row.n} — ${esc(row.purpose)} turn ${e.turn}</title>
<style>
body{font:13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;margin:24px;color:#17202a}h1{font-size:20px}h2{font-size:15px;margin:22px 0 8px}.meta{color:#5b6570;margin:6px 0}.grid{display:grid;grid-template-columns:1fr;gap:18px}pre{white-space:pre-wrap;word-break:break-word;background:#f6f8fa;border:1px solid #d8dee4;border-radius:6px;padding:12px;max-height:none}a{color:#0969da}.nav{display:flex;gap:14px;margin:12px 0 20px}.badge{display:inline-block;border:1px solid #d0d7de;border-radius:12px;padding:1px 8px;margin-right:6px;background:white}</style>
<h1>Call ${row.n}: ${esc(row.purpose)} · turn ${e.turn}</h1>
<div class="meta"><span class="badge">seq ${e.seq}</span><span class="badge">${esc(e.wire.shape)}</span><span class="badge">${esc(responseMode)}</span><span class="badge">${esc(usageOf(e))}</span></div>
<div class="meta">endpoint <code>${esc(e.wire.endpoint)}</code>${e.responseId ? ` · response id <code>${esc(e.responseId)}</code>` : ""}${toolNames(e) ? ` · tools called <code>${esc(toolNames(e))}</code>` : ""}</div>
<div class="nav"><a href="index.html">index</a>${prevPage ? `<a href="${prevPage}">← previous</a>` : ""}${nextPage ? `<a href="${nextPage}">next →</a>` : ""}<a href="${row.requestFile}">request.json</a><a href="${row.responseFile}">response.json</a></div>
<div class="grid"><section><h2>Input request body sent to provider</h2><pre>${requestPretty}</pre></section>
<section><h2>Final response from provider</h2><pre>${responsePretty}</pre></section></div>`;
	writeFileSync(path.join(outDir, row.pageFile), html);
}

const tableRows = rows.map((row, i) => {
	const e = row.e;
	return `<tr><td>${i + 1}</td><td><a href="${row.pageFile}">${esc(row.purpose)}</a></td><td>${e.turn}</td><td>${e.seq}</td><td>${esc(e.wire.shape)}</td><td>${esc(usageOf(e))}</td><td>${esc(toolNames(e))}</td><td><a href="${row.requestFile}">request</a></td><td><a href="${row.responseFile}">response</a></td></tr>`;
}).join("\n");
writeFileSync(path.join(outDir, "index.html"), `<!doctype html><meta charset="utf-8"><title>wire transcript</title>
<style>body{font:13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;margin:24px}table{border-collapse:collapse}td,th{border:1px solid #d8dee4;padding:5px 8px}th{background:#f6f8fa}a{color:#0969da}.note{color:#5b6570;max-width:1000px}</style>
<h1>Exact provider wire transcript</h1>
<p class="note">One row per model invocation, in durable-log order. <b>planning/recap</b> rows are auxiliary calls; <b>main</b> rows are agent turns. Responses-shape rows show the terminal <code>response.completed</code> object — direct message/function_call output items and usage — not token-by-token SSE deltas.</p>
<table><thead><tr><th>#</th><th>purpose</th><th>turn</th><th>seq</th><th>shape</th><th>usage</th><th>tool calls</th><th>request</th><th>response</th></tr></thead><tbody>${tableRows}</tbody></table>`);
console.log(`wire transcript: ${path.join(outDir, "index.html")} (${wires.length} calls)`);
