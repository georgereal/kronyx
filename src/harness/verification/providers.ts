/**
 * Adapters over host-authorized fixture operations. The model cannot supply
 * transport addresses, browser scripts, database queries or credentials.
 * Resources are scoped to one invocation, including negative controls.
 */
import { isDeepStrictEqual } from "node:util";
import type { Capture, Domain, IndependentHost } from "./independent";

interface Fixture {
	close(): Promise<void>;
}
interface ApiFixture extends Fixture {
	invoke(signal: AbortSignal): Promise<Response>;
	readState?(signal: AbortSignal): Promise<unknown>;
}
interface BrowserFixture extends Fixture {
	interact(signal: AbortSignal): Promise<void>;
	readAccessible(signal: AbortSignal): Promise<unknown>;
	destination(): string;
	reload(signal: AbortSignal): Promise<void>;
}
interface DatabaseFixture extends Fixture {
	/** The host opens a disposable, migrated and seeded transaction. */
	read(signal: AbortSignal): Promise<unknown>;
	apply(signal: AbortSignal): Promise<void>;
	constraintRejected(signal: AbortSignal): Promise<boolean>;
	rollback(): Promise<void>;
}
interface Fixtures {
	api: ApiFixture;
	browser: BrowserFixture;
	database: DatabaseFixture;
	values: Fixture & { read(signal: AbortSignal): Promise<unknown> };
}
export type AuthorizedFixtures = {
	[K in Domain]?: (id: string, scope: string, signal: AbortSignal) => Promise<Fixtures[K]>;
};

function wrap<K extends Domain>(open: NonNullable<AuthorizedFixtures[K]>, collect: (fixture: Fixtures[K], signal: AbortSignal) => Promise<Extract<Capture, { domain: K }>>) {
	return async (id: string, scope: string, signal: AbortSignal) => {
		const fixture = await open(id, scope, signal);
		try {
			signal.throwIfAborted();
			return await collect(fixture, signal);
		} finally {
			await fixture.close();
		}
	};
}

/** Only configure providers where the host supplies the capability. */
export function fixtureProviders(f: AuthorizedFixtures): IndependentHost["providers"] {
	const providers: IndependentHost["providers"] = {};
	if (f.values) providers.values = wrap<"values">(f.values, async (fixture, signal) => ({ domain: "values", value: await fixture.read(signal) }));
	if (f.api) providers.api = wrap<"api">(f.api, async (fixture, signal) => {
		const response = await fixture.invoke(signal);
		const headers: Record<string, string> = {};
		response.headers.forEach((v, k) => { headers[k] = v; });
		const text = await response.text();
		let body: unknown = text;
		if (text && /\bjson\b/i.test(headers["content-type"] ?? "")) {
			try { body = JSON.parse(text); } catch { body = undefined; }
		}
		const state = await fixture.readState?.(signal);
		return { domain: "api", status: response.status, headers, body, state };
	});
	if (f.browser) providers.browser = wrap<"browser">(f.browser, async (fixture, signal) => {
		await fixture.interact(signal);
		const accessible = await fixture.readAccessible(signal);
		const destination = fixture.destination();
		await fixture.reload(signal);
		return { domain: "browser", accessible, destination, afterReload: await fixture.readAccessible(signal) };
	});
	if (f.database) providers.database = wrap<"database">(f.database, async (fixture, signal) => {
		const before = await fixture.read(signal);
		let rows: unknown;
		let constraintRejected: boolean;
		try {
			await fixture.apply(signal);
			rows = await fixture.read(signal);
			constraintRejected = await fixture.constraintRejected(signal);
		} finally {
			await fixture.rollback();
		}
		const restored = await fixture.read(signal);
		return { domain: "database", before, rows, constraintRejected, rolledBack: isDeepStrictEqual(before, restored) };
	});
	return providers;
}
