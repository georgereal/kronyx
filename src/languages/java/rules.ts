/** Java's rule files. A new library: its JSON file, and a line here. */
import { join, type RuleFile } from "../engine/files";
import gradle from "./rules/gradle.json";
import java from "./rules/java.json";
import javac from "./rules/javac.json";
import junit from "./rules/junit.json";
import maven from "./rules/maven.json";
import spring from "./rules/spring.json";
import mockito from "./rules/mockito.json";

export const RULE_FILES = { spring, gradle, junit, mockito, java, maven, javac };
export const RULES = join(Object.values(RULE_FILES) as unknown as RuleFile[]);
