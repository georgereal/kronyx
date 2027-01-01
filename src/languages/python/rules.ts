/** Python's rule files. A new library: its JSON file, and a line here. */
import { join, type RuleFile } from "../engine/files";
import pandas from "./rules/pandas.json";
import pytest from "./rules/pytest.json";
import python from "./rules/python.json";

export const RULE_FILES = { pandas, pytest, python };
export const RULES = join(Object.values(RULE_FILES) as unknown as RuleFile[]);
