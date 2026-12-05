import { describe, expect, it } from "vitest";
import { StallWatch } from "../../src/harness/core/stall";

function clock() {
	let t = 0;
	return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("StallWatch (PLAN-022 1.2 silent-hang watchdog)", () => {
	it("announces a stall once after the threshold passes with no activity", () => {
		const c = clock();
		const stalls: number[] = [];
		const watch = new StallWatch({ thresholdMs: 1000, now: c.now, onStall: (ms) => stalls.push(ms) });
		c.advance(999);
		watch.check();
		expect(stalls).toEqual([]);
		c.advance(1);
		watch.check();
		watch.check();
		expect(stalls).toEqual([1000]);
	});

	it("any activity resets the clock, so a streaming model call never reads as stalled", () => {
		const c = clock();
		const stalls: number[] = [];
		const watch = new StallWatch({ thresholdMs: 1000, now: c.now, onStall: (ms) => stalls.push(ms) });
		for (let i = 0; i < 10; i++) {
			c.advance(900);
			watch.touch();
			watch.check();
		}
		expect(stalls).toEqual([]);
	});

	it("re-arms after activity, so a second quiet stretch is announced again", () => {
		const c = clock();
		const stalls: number[] = [];
		const watch = new StallWatch({ thresholdMs: 1000, now: c.now, onStall: (ms) => stalls.push(ms) });
		c.advance(1000);
		watch.check();
		watch.touch();
		c.advance(1000);
		watch.check();
		expect(stalls).toEqual([1000, 1000]);
	});

	it("a held watch (waiting on the user's approval) does not stall", () => {
		const c = clock();
		const stalls: number[] = [];
		const watch = new StallWatch({ thresholdMs: 1000, now: c.now, onStall: (ms) => stalls.push(ms) });
		watch.hold();
		watch.hold();
		c.advance(5000);
		watch.check();
		expect(stalls).toEqual([]);
		watch.release();
		watch.check();
		expect(stalls).toEqual([]);
		watch.release();
		c.advance(1000);
		watch.check();
		expect(stalls).toEqual([1000]);
	});
});
