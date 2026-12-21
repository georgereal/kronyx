import * as path from "node:path";
import * as vscode from "vscode";
import type { SymbolProbe } from "../harness/core/policies/symbols";
import { parseSymbolLine } from "../harness/tools/symbolFacts";

/**
 * IDE SymbolProbe: answers "what does the real classpath offer at this error
 * site" — package members via the completion provider at the qualified
 * reference's last dot, and workspace-symbol matches for the unresolved name.
 * Read-only: opens documents but never edits. Every API call is time-boxed;
 * any failure resolves to undefined (the note simply stays off).
 */
const TIMEOUT_MS = 5_000;
const COMPLETION_KINDS = new Set([vscode.CompletionItemKind.Class, vscode.CompletionItemKind.Interface, vscode.CompletionItemKind.Enum, vscode.CompletionItemKind.Module, vscode.CompletionItemKind.Struct]);
const MEMBER_KINDS = new Set([vscode.CompletionItemKind.Method, vscode.CompletionItemKind.Field, vscode.CompletionItemKind.Property]);

const withTimeout = <T>(p: PromiseLike<T> | Thenable<T>, ms: number): Promise<T | undefined> =>
	Promise.race([Promise.resolve(p), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms))]).catch(() => undefined);

export function createIdeSymbolProbe(workspaceRoot: string): SymbolProbe {
	return {
		resolve: async ({ path: rel, line, symbol, locationClass }) => {
			const abs = path.isAbsolute(rel) ? rel : path.join(workspaceRoot, rel);
			const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs)).then((d) => d, () => undefined);
			if (!doc) return undefined;
			const out: {
				packageMembers?: { pkg: string; members: string[] };
				receiverMembers?: { receiver: string; members: string[] };
				staticImports?: { name: string; qualifier: string }[];
				matches?: { name: string; container?: string; kind?: string }[];
			} = {};
			const lineText = doc.lineAt(Math.min(Math.max(0, line - 1), doc.lineCount - 1)).text;
			// Member-level errors (`symbol: method X, location: class Y`): the
			// failing line usually IS the call site (`receiver.getSheets(...)`), so
			// completion at the member name enumerates the receiver type's real
			// members — the correction "Y has getSheetsData, … — X does not exist".
			if (symbol && locationClass) {
				const memberAt = lineText.indexOf(`.${symbol}`);
				const bareAt = memberAt < 0 ? lineText.indexOf(symbol) : -1;
				const col = memberAt >= 0 ? memberAt + 1 : bareAt;
				if (col >= 0) {
					const list = await withTimeout(
						vscode.commands.executeCommand<vscode.CompletionList>("vscode.executeCompletionItemProvider", doc.uri, new vscode.Position(line - 1, col)),
						TIMEOUT_MS,
					);
					const members = [...new Set((list?.items ?? [])
						.filter((i) => MEMBER_KINDS.has(i.kind ?? vscode.CompletionItemKind.Text))
						.map((i) => (typeof i.label === "string" ? i.label : i.label.label).replace(/\(.*$/, "")))]
						.sort()
						.slice(0, 60);
					if (members.length) out.receiverMembers = { receiver: locationClass, members };
					// Static members offered from another class carry their qualifier on the item
					// (`labelDetails.description` or `detail`). The qualifier names the import to add.
					const statics = (list?.items ?? []).flatMap((i) => {
						const name = typeof i.label === "string" ? i.label : i.label.label;
						const details = (i as { labelDetails?: { description?: string } }).labelDetails?.description;
						const raw = (details ?? i.detail ?? "").replace(/^\(|\)$/g, "").trim();
						return name === symbol && i.kind === vscode.CompletionItemKind.Method && /^[\w.$]+$/.test(raw) ? [{ name, qualifier: raw }] : [];
					});
					if (statics.length) out.staticImports = [...new Map(statics.map((s) => [s.qualifier, s])).values()].slice(0, 3);
				}
			}
			const query = parseSymbolLine(lineText);
			if (query) {
				const list = await withTimeout(
					vscode.commands.executeCommand<vscode.CompletionList>("vscode.executeCompletionItemProvider", doc.uri, new vscode.Position(line - 1, query.afterDot)),
					TIMEOUT_MS,
				);
				const members = [...new Set((list?.items ?? [])
					.filter((i) => COMPLETION_KINDS.has(i.kind ?? vscode.CompletionItemKind.Text))
					.map((i) => (typeof i.label === "string" ? i.label : i.label.label)))]
					.sort()
					.slice(0, 60);
				if (members.length) out.packageMembers = { pkg: query.pkg, members };
			}
			// The name to search the workspace for. javac's "package X does not
			// exist" extraction yields the dotted package as `symbol`, which
			// symbol search can never hit — but the import line itself carries
			// the simple class name (`import org.openxml4j.exceptions.InvalidFormatException`
			// — solar dropping the org.apache.poi prefix; measured in run 03-55,
			// 10/10 probes empty). Prefer the simple capitalized trailing segment.
			const importMatch = /^\s*import\s+(?:static\s+)?([\w.]+)/.exec(lineText);
			const simpleName = (() => {
				const fq = importMatch?.[1];
				const tail = fq?.split(".").pop();
				if (tail && /^[A-Z]/.test(tail)) return tail;
				return symbol;
			})();
			if (simpleName) {
				const hits = await withTimeout(
					vscode.commands.executeCommand<vscode.SymbolInformation[]>("vscode.executeWorkspaceSymbolProvider", simpleName),
					TIMEOUT_MS,
				);
				const matches = (hits ?? [])
					.filter((h) => h.name === simpleName || h.name.endsWith(`.${simpleName}`) || h.name.startsWith(simpleName))
					.slice(0, 10)
					.map((h) => ({ name: h.name, ...(h.containerName ? { container: h.containerName } : {}), kind: vscode.SymbolKind[h.kind] }));
				if (matches.length) out.matches = matches;
			}
			return out.packageMembers || out.receiverMembers || out.staticImports || out.matches ? out : undefined;
		},
	};
}
