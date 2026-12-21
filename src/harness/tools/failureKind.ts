/** Failure classification shared by the loop and steering (vscode-free). */

export function isBehaviorFailure(output: string): boolean {
	const ran = /AssertionFailedError|AssertionError|expected:\s*<[^>]*> but was:\s*<|Tests run: \d+, Failures: [1-9]|Tests run: \d+, Failures: \d+, Errors: [1-9]|\d+ (?:failing|failed)\b|FAIL\b.*\.(?:test|spec)\./.test(output);
	const compileGap = /COMPILATION ERROR|cannot find symbol|does not exist|NoSuchMethodError|NoClassDefFoundError|ClassNotFoundException|cannot be applied to given types|error TS\d+|SyntaxError/.test(output);
	return ran && !compileGap;
}
