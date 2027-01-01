/** Libraries from Maven Central, for Maven and Gradle builds. */
import { isRelease, newer, type Packages } from "../engine/packages";
import { readText } from "../engine/read";
import { isGradle } from "./gradle";

const GRADLE = ["build.gradle", "build.gradle.kts"];
const buildFile = (root: string): { file: string; text: string } | undefined => [...(isGradle(root) ? GRADLE : ["pom.xml"])].flatMap((file) => { const text = readText(root, file); return text === undefined ? [] : [{ file, text: text.replace(/<!--[\s\S]*?-->/g, "") }]; })[0];
const parts = (name: string): [group: string, artifact: string] | undefined => { const [g, a, more] = name.split(":"); return g && a && more === undefined ? [g, a] : undefined; };
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The libraries a build names, with the version as it is written there (a number, or `${poi.version}`). */
function named(text: string): Array<{ group: string; artifact: string; version?: string }> {
	const maven = [...text.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)].map((m) => { const one = (tag: string) => new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`).exec(m[1]!)?.[1]; return { group: one("groupId") ?? "", artifact: one("artifactId") ?? "", ...(one("version") ? { version: one("version")! } : {}) }; });
	const gradle = [...text.matchAll(/["']([\w.-]+):([\w.-]+)(?::([^"':]+))?["']/g)].map((m) => ({ group: m[1]!, artifact: m[2]!, ...(m[3] ? { version: m[3] } : {}) }));
	return [...maven, ...gradle];
}

/** Parts of one library are used in one version: `poi-ooxml` in the version of the `poi` that is there. */
const sibling = (root: string, group: string): string | undefined => named(buildFile(root)?.text ?? "").find((d) => d.group === group && d.version)?.version;
/** Spring Boot's own parent and plugin give its libraries their versions. */
const managed = (root: string, group: string): boolean => group === "org.springframework.boot" && /spring-boot-starter-parent|spring-boot-dependencies|io\.spring\.dependency-management/.test(buildFile(root)?.text ?? "");

export const javaPackages: Packages = {
	registry: "Maven Central",
	nameForm: "group:artifact",
	builtIn: (name) => /^(?:java|jdk)\./.test(name),
	declared: (root, name) => { const p = parts(name); const text = buildFile(root)?.text ?? ""; return p ? named(text).some((d) => d.group === p[0] && d.artifact === p[1]) : new RegExp(`<artifactId>\\s*${escaped(name)}\\s*<|:${escaped(name)}[:"']`).test(text); },
	lookup: async (root, name, get) => {
		const p = parts(name);
		// Central finds nothing by a bare name; its search is too slow to wait for.
		if (!p) return { near: [] };
		const said = await get(`https://repo1.maven.org/maven2/${p[0].replace(/\./g, "/")}/${p[1]}/maven-metadata.xml`);
		if (said?.status === 404) return { near: [] };
		const versions = said?.status === 200 ? [...said.text.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]!) : [];
		if (!versions.length) return undefined;
		const beside = sibling(root, p[0]);
		const latest = (versions.some(isRelease) ? versions.filter(isRelease) : versions).sort(newer).at(-1)!;
		return { name, version: beside && (/^\$/.test(beside) || versions.includes(beside)) ? beside : latest };
	},
	add: (root, name, version) => {
		const p = parts(name) ?? ["", name];
		const v = managed(root, p[0]) ? undefined : version;
		const file = buildFile(root)?.file ?? "pom.xml";
		if (!isGradle(root)) return `add to <dependencies> in ${file}: \`<dependency><groupId>${p[0]}</groupId><artifactId>${p[1]}</artifactId>${v ? `<version>${v}</version>` : ""}</dependency>\``;
		const at = [name, ...(v ? [v] : [])].join(":");
		return `add to \`dependencies\` in ${file}: \`implementation${/\.kts$/.test(file) ? `("${at}")` : ` "${at}"`}\``;
	},
};
