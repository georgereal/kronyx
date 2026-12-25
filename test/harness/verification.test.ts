import { describe, expect, it } from "vitest";
import { isVerificationCommand, verificationExitCanBeMasked } from "../../src/harness/tools/verification";

describe("verification command semantics ledger", () => {
	it("recognizes build-tool goals and wrapper invocations", () => {
		expect(isVerificationCommand("mvn -q test")).toBe(true);
		expect(isVerificationCommand("./mvnw -DskipTests compile")).toBe(true);
		expect(isVerificationCommand("./gradlew build")).toBe(true);
		expect(isVerificationCommand("npm run typecheck")).toBe(true);
	});

	it("recognizes inherently validating tools, including through dispatch wrappers", () => {
		expect(isVerificationCommand("pytest -q")).toBe(true);
		expect(isVerificationCommand("npx tsc --noEmit")).toBe(true);
		expect(isVerificationCommand("go test ./...")).toBe(true);
		expect(isVerificationCommand("cargo check")).toBe(true);
	});

	it("does not classify non-validating invocations as verification", () => {
		expect(isVerificationCommand("cat pom.xml")).toBe(false);
		expect(isVerificationCommand("mvn dependency:tree")).toBe(false);
		expect(isVerificationCommand("npm ls typescript")).toBe(false);
	});

	it("treats sequences, fallbacks, newlines, and backgrounding as exit-masking", () => {
		expect(verificationExitCanBeMasked("mvn test; echo done")).toBe(true);
		expect(verificationExitCanBeMasked("./mvnw test; echo done")).toBe(true);
		expect(verificationExitCanBeMasked("./gradlew test; echo done")).toBe(true);
		expect(verificationExitCanBeMasked("mvn test || echo recovered")).toBe(true);
		expect(verificationExitCanBeMasked("mvn test\necho done")).toBe(true);
		expect(verificationExitCanBeMasked("mvn test & echo launched")).toBe(true);
	});

	it("treats && and pipelines as failure-closed for this runner", () => {
		expect(verificationExitCanBeMasked("mvn test && echo done")).toBe(false);
		expect(verificationExitCanBeMasked("mvn test 2>&1 | tail -40")).toBe(false);
	});

	it("ignores shell operators inside quotes and trailing harmless separators", () => {
		expect(verificationExitCanBeMasked('mvn test -Dexample="a;b"')).toBe(false);
		expect(verificationExitCanBeMasked("mvn test;")).toBe(false);
	});
});

describe("classpath lookups are not verification", () => {
	it("a dependency:build-classpath lookup is not a build or test command", () => {
		expect(isVerificationCommand("mvn -q dependency:build-classpath -Dmdep.outputFile=/dev/stdout")).toBe(false);
		expect(isVerificationCommand("mvn -q dependency:build-classpath 2>/dev/null | tail -1")).toBe(false);
	});
	it("real goals still validate, including plugin-qualified and whole-argument forms", () => {
		expect(isVerificationCommand("mvn -q test")).toBe(true);
		expect(isVerificationCommand("mvn clean compile")).toBe(true);
		expect(isVerificationCommand("gradle :app:test")).toBe(true);
		expect(isVerificationCommand("mvn surefire:test")).toBe(true);
	});
});
