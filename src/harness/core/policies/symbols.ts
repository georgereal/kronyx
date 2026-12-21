/**
 * Symbol probe (vscode-free port): a seam for hosts that can answer
 * language-server questions against the project's real classpath — the
 * correction for invented-API failures (a model guessing `XSSFWorkbookEventReader`
 * because nothing showed it the actual package members). The kernel and cloud
 * evals never require this; absent = symbol-facts notes stay off.
 */

export interface SymbolProbe {
	/** Language-server facts for an unresolved symbol at path:line (1-based).
	 *  Undefined = unavailable (no language server, probe failed, timed out). */
	resolve(q: { path: string; line: number; symbol?: string; locationClass?: string }): Promise<{
		/** Members of the package the failing line imports/references. */
		packageMembers?: { pkg: string; members: string[] };
		/** Members of the receiver class a missing method/field was called on
		 *  (javac's `location: class Y`) — the member-level correction. */
		receiverMembers?: { receiver: string; members: string[] };
		/** Static members the completion provider offers at the site, with the class they come from
		 *  (a JUnit `assertTrue` is offered without an import). Missing from the scope, present to import. */
		staticImports?: { name: string; qualifier: string }[];
		/** Workspace symbols matching the unresolved name. */
		matches?: { name: string; container?: string; kind?: string }[];
	} | undefined>;
}
