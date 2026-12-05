/**
 * Context-window lookup shared by the IDE and the eval (vscode-free). Both resolve a
 * model's window from the same profile catalog, so a budget measured in an eval is the
 * budget the IDE uses for that model.
 */

export interface WindowedModel {
	id: string;
	contextWindow?: number;
}

/** The window the first entry for `modelId` declares, if any. */
export const contextWindowIn = (modelId: string, models: ReadonlyArray<WindowedModel> | undefined): number | undefined =>
	models?.find((m) => m.id === modelId)?.contextWindow;
