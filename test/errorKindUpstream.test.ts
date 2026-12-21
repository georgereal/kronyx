import { describe, expect, it } from "vitest";
import { classifyRunError } from "../src/agent/errorKind";

describe("classifyRunError — upstream stalls are retryable network errors", () => {
	it.each(["Upstream idle timeout exceeded", "HTTP 504: Gateway Timeout", "HTTP 502: Bad Gateway", "503 Service Unavailable", "upstream connect error"])("%s", (msg) => {
		expect(classifyRunError(msg)).toEqual({ errorKind: "network", retryable: true });
	});
	it("does not swallow terminal errors", () => {
		expect(classifyRunError("HTTP 402: insufficient credits").errorKind).toBe("provider_quota");
		expect(classifyRunError("HTTP 401 unauthorized").errorKind).toBe("auth");
	});
});
