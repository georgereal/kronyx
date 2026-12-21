/** IDE build provenance for durable run control (PLAN-025). These facts answer
 *  "which exact extension artifact ran?" — without them an IDE eval cannot be a
 *  trustworthy measurement. */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import type { RunControl } from "../harness/control/types";

declare const __BUILD_ID__: string;

const execFileAsync = promisify(execFile);

function embeddedBuildId(): string | undefined {
	try {
		return typeof __BUILD_ID__ === "string" && __BUILD_ID__ ? __BUILD_ID__ : undefined;
	} catch {
		return undefined;
	}
}

async function gitFact(cwd: string, args: string[]): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { timeout: 3000 });
		return stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

export async function ideBuildProvenance(context: vscode.ExtensionContext): Promise<Partial<RunControl["provenance"]>> {
	const extensionPath = context.extensionPath;
	const bundlePath = path.join(extensionPath, "dist", "extension.js");
	const [bundle, gitSha, gitStatus] = await Promise.all([
		fs.readFile(bundlePath).catch(() => undefined),
		gitFact(extensionPath, ["rev-parse", "HEAD"]),
		gitFact(extensionPath, ["status", "--porcelain"]),
	]);
	return {
		extensionVersion: context.extension?.packageJSON?.version,
		...(embeddedBuildId() ? { buildId: embeddedBuildId() } : {}),
		...(bundle ? { bundleHash: createHash("sha256").update(bundle).digest("hex") } : {}),
		...(gitSha ? { gitSha } : {}),
		...(gitStatus !== undefined ? { gitDirty: gitStatus.length > 0 } : {}),
	};
}
