/**
 * Reference probe (vscode-free): a seam for the finish-time integration gate.
 * The kernel and default steering never require this — it is wired in only by
 * hosts that can answer "does anything in the workspace reference this
 * symbol?", so the finish gate can distinguish integrated work from a
 * parallel-universe artifact. Absent = the gate stays off.
 */

export interface ReferenceProbe {
	/** Workspace-relative paths of files (excluding `exclude`) whose text contains `symbol` as a whole word. Undefined = probe unavailable. */
	referencedBy(symbol: string, opts: { exclude: string[]; extensions: string[] }): Promise<string[] | undefined>;
}
