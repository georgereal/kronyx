/**
 * Silent-hang watchdog (vscode-free). A run that stops producing activity must
 * look stalled, never like slow thinking. Activity is any emitted event — stream
 * deltas included, so a model call only counts while its stream is receiving.
 * Waiting on the user (an open approval/question prompt) is held, not stalled.
 */

export const DEFAULT_STALL_MS = 180_000;
const DEFAULT_INTERVAL_MS = 15_000;

export interface StallWatchOptions {
	thresholdMs?: number;
	intervalMs?: number;
	now?: () => number;
	onStall: (idleMs: number) => void;
}

export class StallWatch {
	private last: number;
	private holds = 0;
	private flagged = false;
	private timer: ReturnType<typeof setInterval> | undefined;
	private readonly thresholdMs: number;
	private readonly intervalMs: number;
	private readonly now: () => number;

	constructor(private readonly opts: StallWatchOptions) {
		this.thresholdMs = opts.thresholdMs ?? DEFAULT_STALL_MS;
		this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
		this.now = opts.now ?? Date.now;
		this.last = this.now();
	}

	/** Any activity resets the clock and re-arms the stall announcement. */
	touch(): void {
		this.last = this.now();
		this.flagged = false;
	}

	/** Waiting on the user: the clock does not run while a prompt is open. */
	hold(): void {
		this.holds++;
	}

	release(): void {
		this.holds = Math.max(0, this.holds - 1);
		if (this.holds === 0) this.touch();
	}

	start(): void {
		this.touch();
		this.stop();
		this.timer = setInterval(() => this.check(), this.intervalMs);
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** Announces a stall once per quiet stretch. */
	check(): void {
		if (this.flagged || this.holds > 0) return;
		const idleMs = this.now() - this.last;
		if (idleMs < this.thresholdMs) return;
		this.flagged = true;
		this.opts.onStall(idleMs);
	}
}
