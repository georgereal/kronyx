/** Real browser negative control. All requests are intercepted in an isolated
 * context. Set KRONYX_TEST_CHROME to the installed Chromium executable. */
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { fixtureProviders } from "../../src/harness/verification/providers";
import { observe, type IndependentCheck } from "../../src/harness/verification/independent";

it.skipIf(!process.env.KRONYX_TEST_CHROME)("verifies persistence across reload, including a misleading success response", async () => {
	const browser = await chromium.launch({ executablePath: process.env.KRONYX_TEST_CHROME, headless: true });
	try {
		for (const persist of [true, false]) {
			const db = new DatabaseSync(":memory:");
			db.exec("CREATE TABLE saved(label TEXT NOT NULL)");
			const context = await browser.newContext({ serviceWorkers: "block" });
			try {
				await context.route("**/*", async route => {
					const request = route.request();
					const url = new URL(request.url());
					if (url.origin !== "https://fixture.invalid") return route.abort();
					if (url.pathname === "/save" && request.method() === "POST") {
						if (persist) db.prepare("INSERT INTO saved VALUES (?)").run("Saved");
						return route.fulfill({ status: 201, json: { ok: true } });
					}
					const state = db.prepare("SELECT label FROM saved").get()?.label ?? "Empty";
					return route.fulfill({ contentType: "text/html", body: `<button>Save</button><output>${state}</output>
						<script>document.querySelector('button').onclick = async () => {
							const result = await fetch('/save', {method: 'POST'});
							if (result.status === 201) {
								history.pushState({}, '', '/saved');
								document.querySelector('output').textContent = 'Saved';
							}
						}</script>` });
				});
				const check: IndependentCheck = { id: "save", scope: "local", requirement: "r1", revision: () => "fixture-v1", domain: "browser",
					assertions: ["accessible", "destination", "afterReload"].map(field => ({ field, rule: { kind: "equal", expected: field === "destination" ? "/saved" : "Saved" } })) };
				const providers = fixtureProviders({ browser: async () => {
					const page = await context.newPage();
					page.setDefaultTimeout(5000);
					return {
						async interact() {
							await page.goto("https://fixture.invalid/");
							await page.getByRole("button", { name: "Save" }).click();
							await page.waitForURL("https://fixture.invalid/saved");
						},
						readAccessible: () => page.getByRole("status").innerText(),
						destination: () => new URL(page.url()).pathname,
						reload: async () => { await page.reload(); },
						close: () => page.close(),
					};
				} });
				const observation = await observe({ checks: [check], providers }, check, new AbortController().signal);
				expect(observation.status, observation.reason).toBe(persist ? "met" : "unmet");
				if (!persist) expect(observation.reason).toBe("Assertion 3 (equal) failed");
			} finally {
				await context.close();
				db.close();
			}
		}
	} finally { await browser.close(); }
}, 60000);
