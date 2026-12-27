import { describe, expect, it } from "vitest";
import { missingClassOf, withDependencyClasspath } from "../../src/languages/java/runClasspath";

// The exact command adv-nemotron-v2 repeated seven times (T29, T32–T38).
const V2 = "cd /ws && java -cp target/classes com.threadestimator.ThreadEstimator repos.csv repos_dupes.csv repos_more.csv --sort=size --top=3 2>&1";

describe("missingClassOf", () => {
	it("reads the class from NoClassDefFoundError and ClassNotFoundException", () => {
		expect(missingClassOf("Error: Unable to initialize main class com.x.Main\nCaused by: java.lang.NoClassDefFoundError: org/apache/poi/ss/usermodel/Workbook")).toBe("org.apache.poi.ss.usermodel.Workbook");
		expect(missingClassOf("Exception in thread \"main\" java.lang.ClassNotFoundException: com.fasterxml.jackson.databind.ObjectMapper")).toBe("com.fasterxml.jackson.databind.ObjectMapper");
		expect(missingClassOf("java.lang.NoClassDefFoundError: org/a/Outer$Inner")).toBe("org.a.Outer.Inner");
	});

	it("is undefined for other failures", () => {
		expect(missingClassOf("exit 1\nError: input file not found")).toBeUndefined();
	});
});

describe("withDependencyClasspath", () => {
	it("adds the Maven-built classpath to the model's own -cp and keeps everything else", () => {
		expect(withDependencyClasspath(V2)).toBe(
			'cd /ws && mvn -q dependency:build-classpath -Dmdep.outputFile=target/classpath.txt && java -cp "target/classes:$(cat target/classpath.txt)" com.threadestimator.ThreadEstimator repos.csv repos_dupes.csv repos_more.csv --sort=size --top=3 2>&1',
		);
	});

	it("handles a quoted -classpath and the platform delimiter", () => {
		expect(withDependencyClasspath('java -classpath "target/classes" App x', ";")).toBe('mvn -q dependency:build-classpath -Dmdep.outputFile=target/classpath.txt && java -classpath "target/classes;$(cat target/classpath.txt)" App x');
	});

	it("is undefined when there is no java -cp segment", () => {
		expect(withDependencyClasspath("java -jar target/app.jar")).toBeUndefined();
		expect(withDependencyClasspath("mvn -q compile")).toBeUndefined();
	});
});
