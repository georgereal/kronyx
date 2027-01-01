#!/usr/bin/env python3
"""Collects how models really answer, from the recorded runs, for the random walks of eval/walk.ts.

Writes eval/walk-moves.json: the forms they run tests in, what they look around with, malformed edits, prose beside a call and
closing replies. Workspace paths, files and test commands become placeholders. No model is called.

    python3 eval/harvestMoves.py
"""
import collections, glob, json, re

TEST = re.compile(r"(?:\./)?(?:mvnw?|gradlew?|npm|python3 -m unittest|pytest)\b(?:(?!\d?>)[^|;&\n])*\b(?:test|unittest|pytest)\b(?:(?!\d?>)[^|;&\n])*")
WORKSPACE = re.compile(r"(?:/private)?/(?:var|Volumes|tmp)/\S*?kronyx-eval-ws-\w+")
FILE = re.compile(r"(?<![\w/.-])(?:\./)?(?:[\w.-]+/)*[\w-]+\.(?:java|py|js|mjs|ts)\b")
UNSAFE = re.compile(r"\brm\b|\bkill|\bgit\b|sed -i|\bmv\b|\bcp\b|\bjava\b|\bsudo\b|\bsleep\b|tee |>>|node -e|calculator|<<'?EOF")
CLOSING = re.compile(r"\b(?:complete|completed|done|pass(?:es|ed|ing)?|finished|summary)\b", re.I)
NOT_CLOSING = re.compile(r"\[earlier:|REUSE:|SHARED:|\bblock(?:ed|er)|unverified|remaining|not (?:yet|done|complete)|next (?:step|action)|let me|I'll|I need|\?\s*$|fail(?:s|ing)\b", re.I)

tests, looks = collections.Counter(), collections.Counter()
says, closing, edits = {}, {}, {}
for log in sorted(glob.glob("results/ide-matrix/*/*/*/session.jsonl")):
    for line in open(log):
        if '"model.response"' not in line[:60]:
            continue
        try:
            e = json.loads(line)
        except ValueError:
            continue
        text, calls = (e.get("text") or "").strip(), e.get("toolCalls") or []
        if text and not calls and len(text) < 2500 and CLOSING.search(text) and not NOT_CLOSING.search(text):
            closing[text] = 1
        if text and calls and len(text) < 1200 and "REUSE:" not in text and "[earlier:" not in text:
            says[text] = 1
        for c in calls:
            i = c.get("input")
            if c["name"] == "edit_file" and isinstance(i, dict) and isinstance(i.get("edits"), str) and len(i["edits"]) < 1500:
                edits[i["edits"]] = 1
            if c["name"] != "run_command" or not isinstance(i, dict):
                continue
            cmd = WORKSPACE.sub("{root}", str(i.get("command", "")))
            if UNSAFE.search(cmd) or len(cmd) > 260:
                continue
            if cmd.count("'") % 2 or cmd.count('"') % 2:
                continue
            m = TEST.search(cmd)
            if m:
                shape = re.sub(r"/tmp/", "{tmp}/", cmd[: m.start()] + "{test}" + (" " if cmd[m.end():].strip() else "") + cmd[m.end():].lstrip())
                if not FILE.search(shape) and shape.count("'") % 2 == 0:
                    tests[shape] += 1
            elif re.match(r"(?:ls|cat|sed -n|head|tail|find|wc|pwd|curl)\b", cmd) and "/tmp" not in cmd:
                looks[FILE.sub("{file}", cmd)] += 1

def spread(d, n):
    keys = sorted(d)
    step = max(1, len(keys) // n)
    return keys[::step][:n]

out = {
    "tests": [k for k, _ in tests.most_common(120)],
    "looks": [k for k, _ in looks.most_common(40)],
    "malformedEdits": spread(edits, 20),
    "says": spread(says, 80),
    "closing": spread(closing, 60),
}
json.dump(out, open("eval/walk-moves.json", "w"), indent=1, ensure_ascii=False)
print({k: len(v) for k, v in out.items()})
