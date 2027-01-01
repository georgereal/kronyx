/**
 * What a model was measured at (vscode-free). A setting that depends on the model's own ability is not guessed from its
 * name or size: `npm run eval:stress` measures it and writes modelLevels.json, and runs read it from there.
 */
import measured from "./modelLevels.json";

export interface ModelLevel {
	/** How many files the model writes in one reply, as well as it writes one. */
	replyFiles: number;
	/** How many separate requests in one message it acts on in one reply. Nothing reads it yet. */
	replyTasks?: number;
	/** The day it was measured, and what came of each size: "3: whole 6/6, right 16/18" are the replies that did every
	 *  item and the items that were right. */
	measured: string;
	files: string;
	tasks?: string;
}

export const MAX_REPLY_FILES = 5;
const LEVELS = measured.models as Readonly<Record<string, ModelLevel>>;

/** The measured level of a model; its id counts with or without the vendor in front. */
export function modelLevel(modelId: string, levels: Readonly<Record<string, ModelLevel>> = LEVELS): ModelLevel | undefined {
	const id = modelId.toLowerCase();
	const bare = (s: string) => s.toLowerCase().split("/").pop()!;
	return Object.entries(levels).find(([k]) => k.toLowerCase() === id)?.[1] ?? Object.entries(levels).find(([k]) => bare(k) === bare(id))?.[1];
}

/** The files a reply is asked for: what the run says, else what was measured, else one. */
export function replyFilesFor(modelId: string, asked?: number, levels?: Readonly<Record<string, ModelLevel>>): { files: number; source: "run" | "measured" | "default" } {
	const whole = (n: number) => Math.min(MAX_REPLY_FILES, Math.max(1, Math.floor(n)));
	if (asked !== undefined && Number.isFinite(asked)) return { files: whole(asked), source: "run" };
	const level = modelLevel(modelId, levels);
	return level ? { files: whole(level.replyFiles), source: "measured" } : { files: 1, source: "default" };
}
