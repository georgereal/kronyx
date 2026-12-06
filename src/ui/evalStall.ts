/** Stall-watchdog decision (pure, vscode-free, unit-tested): the session log
 *  has not grown since `lastGrowthAt` for at least `stallMs`. */
export function shouldStall(lastGrowthAt: number, now: number, stallMs: number): boolean {
	return now - lastGrowthAt >= stallMs;
}
