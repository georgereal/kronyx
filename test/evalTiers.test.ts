/** The ladder of eval/projects: a stack goes on when its tier is solved (scripts/eval-tiers.mjs). */
import { describe, expect, it } from "vitest";
import tiers from "../eval/projects/tiers.json";
import { PROJECTS } from "../eval/projects";
// @ts-expect-error a plain script
import { nextUp, verdict } from "../scripts/eval-tiers.mjs";

const order = { tiers: ["simple", "advanced"], stacks: ["maven", "python"] };
const projects = [{ id: "a", stack: "maven", tier: "simple" }, { id: "b", stack: "maven", tier: "advanced" }, { id: "c", stack: "maven", tier: "advanced" }, { id: "d", stack: "python", tier: "simple" }];
const ids = (runs: object) => (nextUp(projects, runs, order) as Array<{ id: string }>).map((p) => p.id);
const ok = [{ solved: false }, { solved: true }];

describe("the ladder", () => {
	it("goes on when every project of a tier is solved", () => {
		expect(ids({})).toEqual(["a", "d"]);
		expect(ids({ a: [{ solved: false }] })).toEqual(["a", "d"]);
		expect(ids({ a: ok, d: ok })).toEqual(["b", "c"]);
		expect(ids({ a: ok, b: ok, d: ok })).toEqual(["c"]);
		expect(ids({ a: ok, b: ok, c: ok, d: ok })).toEqual([]);
	});
	it("counts a run as solved only when it completed and its project's checks pass", () => {
		const gates = [{ name: "user sees a final summary", pass: false }, { name: "project: one", pass: true }];
		expect(verdict({ status: "completed" }, gates).solved).toBe(true);
		expect(verdict({ status: "paused" }, gates).solved).toBe(false);
		expect(verdict({ status: "completed" }, [...gates, { name: "project: two", pass: false }])).toMatchObject({ solved: false, missed: ["two"], passed: 1, total: 2 });
		expect(verdict({ status: "completed" }, []).solved).toBe(false);
	});
	it("has a project for every stack in every tier", () => {
		const missing = tiers.stacks.flatMap((s) => Object.keys(tiers.tiers).filter((t) => !PROJECTS.some((p) => p.stack === s && p.tier === t)).map((t) => `${s} ${t}`));
		expect(missing).toEqual([]);
		expect(PROJECTS.filter((p) => !tiers.stacks.includes(p.stack) || !(p.tier in tiers.tiers)).map((p) => p.id)).toEqual([]);
	});
});
