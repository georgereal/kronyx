import { describe, expect, it, vi } from "vitest";

const seResult: { value: { facts: string; citations: string[] } | string } = { value: "no stack exchange results" };
vi.mock("../../src/tools/stackExchange", async (importOriginal) => ({ ...(await importOriginal<object>()), stackExchangeResearch: async () => seResult.value }));

vi.mock("../../src/tools/fetchTools", () => ({
	duckduckgoSearch: async () => [
		{ url: "https://blog.example/formulaeval-in-apex", title: "FormulaEval in Apex for Dynamic Formulas" },
		{ url: "https://stackoverflow.com/questions/1/apache-poi-streaming", title: "SO" },
		{ url: "https://example.org/poi-sax", title: "POI SAX guide" },
	],
	fetchPage: async (url: URL) =>
		url.host === "blog.example"
			? { text: "FormulaEval in Apex: evaluate dynamic formulas at runtime. Read this page. Formula builder, return types, template mode, limits, rule engines and interview questions for Salesforce developers." }
			: url.host === "stackoverflow.com"
			? { error: "HTTP 403 Forbidden" }
			: { text: "The event API reads XSSF rows as a stream.\nXSSFReader reader = new XSSFReader(pkg);\nWorkbook wb = new XSSFWorkbook(fis);\nXSSFWorkbook runs out of memory on large files because it loads every cell." },
}));

describe("web research provider", () => {
	it("uses Stack Exchange first and skips the page search when it answers", async () => {
		const { createWebResearchProvider } = await import("../../src/harness/core/policies/research");
		seResult.value = { facts: "From \"Q\" (accepted answer, score 17):\nXSSFReader r = new XSSFReader(pkg);", citations: ["https://stackoverflow.com/a/70"] };
		const r = await createWebResearchProvider().research({ subject: "XSSFReader", goal: "", evidence: "", searchTerms: ["XSSFReader example"] });
		seResult.value = "no stack exchange results";
		expect(r?.citations).toEqual(["https://stackoverflow.com/a/70"]);
		expect(r?.facts).toContain("new XSSFReader(pkg)");
	});

	it("falls through a blocked page to the next hit, uses explicit search terms, and drops lines teaching the avoided construct", async () => {
		const { createWebResearchProvider } = await import("../../src/harness/core/policies/research");
		const r = await createWebResearchProvider().research({ subject: "Apache POI XSSF event reader", goal: "stream rows", evidence: "", language: "java", searchTerms: ["java Apache POI XSSF event reader example"], avoid: ["XSSFWorkbook"] });
		// The off-topic page (an Apex formula blog, measured live) fails the relevance bar and is skipped.
		expect(r?.citations).toEqual(["https://example.org/poi-sax"]);
		expect(r?.facts).toContain("new XSSFReader(pkg)");
		expect(r?.facts).not.toContain("new XSSFWorkbook(fis)");
		expect(r?.facts).toContain("runs out of memory");
	});
});
