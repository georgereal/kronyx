/** Every build tool and test runner the harness knows, from the rule files (vscode-free). Read while modules load, so it
 *  imports no language's code. A project may use several; the first that has what is asked for answers. */
import type { Tool } from "./engine/tools";
import gradle from "./java/rules/gradle.json";
import javac from "./java/rules/javac.json";
import maven from "./java/rules/maven.json";
import npm from "./node/rules/npm.json";
import nodeTests from "./node/rules/tests.json";
import typescript from "./node/rules/typescript.json";
import other from "./other/tools.json";
import node from "./node/rules/node.json";
import python from "./python/rules/python.json";
import pytest from "./python/rules/pytest.json";

export const TOOLS: readonly Tool[] = [...[javac, maven, gradle, typescript, npm, node, pytest, python].map((f) => f.tool), ...nodeTests.tools, ...other.tools] as readonly Tool[];
