/** Asks a package registry (npm, PyPI, Maven Central) about a library by its name (vscode-free). Undefined when it does not answer. */
import type { Get } from "../languages/engine/packages";
import { safeGet } from "./network";

export const createRegistryGet = (allowHosts: readonly string[] = []): Get => async (url) => {
	try {
		// PyPI answers with every file of every version: up to a few MB for a large package.
		const r = await safeGet(new URL(url), { timeoutMs: 8_000, maxBytes: 8_000_000, allowHosts, headers: { accept: "application/json, application/xml;q=0.9, */*;q=0.5", "user-agent": "library-lookup" } });
		return { status: r.status, text: await r.text() };
	} catch { return undefined; }
};
