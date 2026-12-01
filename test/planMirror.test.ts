import { describe, expect, it } from "vitest";
import { planMirrorsBoard } from "../src/harness/core/loop";

describe("planMirrorsBoard", () => {
	it("detects echo-line serialization", () => {
		expect(planMirrorsBoard("# Plan\n- t1 [in_progress] Audit backlog\n  - s1 [pending] Survey")).toBe(true);
	});
	it("detects id-headed sections", () => {
		expect(planMirrorsBoard("## t1 – Explore repo\nsome prose")).toBe(true);
	});
	it("detects board-mapping vocabulary with ids", () => {
		expect(planMirrorsBoard("## Plan board mapping\nt1 covers the audit")).toBe(true);
	});
	it("detects id-colon mapping rows in series", () => {
		expect(planMirrorsBoard("# Plan\n## Backlog mapping to this plan\n- t1: Artifact Audit Toolkit\n- t2: Converter\n- t3: Roadmap")).toBe(true);
	});
	it("detects backlog-mapping vocabulary with ids", () => {
		expect(planMirrorsBoard("## Backlog mapping\nt1 covers the audit phase")).toBe(true);
	});
	it("does not fire on a single id-colon row", () => {
		// one stray row could be coincidence — a series is required
		expect(planMirrorsBoard("# Plan\n- t1: only one mention here\nSome prose about features.")).toBe(false);
	});
	it("does not fire on uppercase tier designations", () => {
		expect(planMirrorsBoard("# Tiers\n- T1: tier-one support\n- T2: tier-two support")).toBe(false);
	});
	it("passes user-language plans", () => {
		expect(planMirrorsBoard("# Multiply feature\n## What changes\nAdd a multiply function to calculator.js, mirroring add.\n## Verification\nRun node --test.")).toBe(false);
	});
	it("does not false-positive on AWS S3 prose", () => {
		expect(planMirrorsBoard("Store artifacts in AWS s3 with versioning enabled. x1 instances are excluded.")).toBe(false);
	});
});
