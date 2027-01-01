/** A command whose build tool could not download something is run again after a wait (vscode-free): the network is not the
 *  model's to mend, and each attempt it makes itself costs a whole request. nemotron tiers-r5-gradle-durations: one Gradle
 *  download timed out, was read as a red test, four reruns were refused, and the run ended on right code. */
import { fetchFailure } from "../../languages/fetch";

/** Waits before the second and the third try. Tests set them to zero. */
export const FETCH_WAITS = { ms: [5_000, 20_000] };
/** How long a command may go on past its time limit while it is still downloading. */
export const FETCH_EXTRA_MS = 10 * 60_000;

export async function retryFetch<T>(run: () => Promise<T>, outputOf: (result: T) => string, signal?: AbortSignal): Promise<T> {
	let result = await run();
	for (const ms of FETCH_WAITS.ms) {
		if (signal?.aborted || !fetchFailure(outputOf(result))) break;
		await new Promise<void>((resolve) => {
			const t = setTimeout(resolve, ms);
			signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
		});
		if (signal?.aborted) break;
		result = await run();
	}
	return result;
}
