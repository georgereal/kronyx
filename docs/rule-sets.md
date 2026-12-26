# Rule sets and command capabilities

## What lives where

- **`rules/default.json`** is the source for the published steering rule set (id `default`). It holds
  overrides, behavior profiles and `shellPatterns`. The file is the reviewable copy; Mongo holds the
  published version that every machine syncs from.
- **`src/harness/tools/capabilities.ts`** is the capability table. It records what each build-tool goal
  and Unix command can do: Maven, Gradle and npm goals (with whether a pass counts as validation) and
  Unix commands (read, search, echo, run, mutate). The Maven, Gradle and npm validating goals used by the
  verification classifier are read from this table. Unix read, search and echo roles are generated from it
  on every run.
- **`src/harness/tools/verificationRules.ts`** holds the remaining verification rules: the executables,
  shared goal words and shell-operator semantics.
- **`test/harness/capabilities.test.ts`** checks every table entry against the real classifier, and checks
  that no Unix command opens a verification. Run it after any change to the table or the classifier.

## Publishing a rule set

The rule set changes in two steps: bump `version` in `rules/default.json`, then publish. Mongo accepts a
publish only when the version goes up.

Two ways have been used:

1. **Direct to Mongo (used for v8 and v9).** A small local script loads `backend/.env` for the connection
   and calls `publishRuleSet` from `backend/src/lib/ruleSets.ts`. Run it from the `backend/` directory so its
   dependencies resolve:

   ```
   cd backend
   node --env-file=.env --import tsx <script>.mts
   ```

   The script reads `rules/default.json`, prints the current version, publishes, and reads back the new one.
   The publisher label is free text; record what the publish was for.

2. **Over HTTP.** `scripts/publish-rule-set.mjs` sends `PUT /api/rule-sets/default` with a Bearer token. The
   route authenticates the token and accepts it only if its user id is listed in `KRONYX_RULE_ADMINS`. It
   needs `KRONYX_RULES_TOKEN` (an admin API key) and the backend's base URL. Reads (`GET`) need any valid key.

   ```
   KRONYX_RULES_TOKEN=<admin key> node scripts/publish-rule-set.mjs rules/default.json --url=<backend base URL>
   ```

The web app does not call this API. The extension reads the set through the backend (`httpRuleSource.ts`).
Each run records the set id and content hash, and a run keeps the set it started with.


## Process for every rule-set change

Do these steps in order. The file in the repo and the published set must always be the same version.

1. Edit `rules/default.json`. Every behavior profile change carries a `reason` that names the run or the measurement behind it.
2. Bump `version` by one. Never change the content without bumping the version: a published set with the same version can't be replaced, and an unbumped file hides the drift (v9 drifted this way until 2026-12-26).
3. Check it parses and see its hash: `npx tsx -e 'import {readFileSync} from "node:fs"; import {parseRuleSet, ruleSetHash} from "./src/harness/rules/ruleSet.ts"; console.log(ruleSetHash(parseRuleSet(JSON.parse(readFileSync("rules/default.json","utf8")))))'`
4. Publish with an **admin** key. Its user id must be in `KRONYX_RULE_ADMINS` in `backend/.env` (the backend reads it at start, so restart after changing it). A non-admin key gets `403 forbidden`. Load the key from `.env.eval` in a subshell so it isn't printed:
   `(set -a; . ./.env.eval; set +a; node scripts/publish-rule-set.mjs rules/default.json --url=http://localhost:3000)`
5. Read back with the same key and compare `version` and `hash` with step 3. The published hash must equal the local one. Note the `publishedBy` label.
6. Add a History entry below: the version, the hash, and what changed.
7. Local evals then load the same set through the extension's sync. Check the `rule set:` line in the output channel, and `harness.control` in the run's log.

**Enforced before evals:** `npm run check-rule-set` compares `rules/default.json` with the published set (same
version, same hash) and exits 1 on drift, 2 if it cannot check. The eval matrix runner runs it before any
model call and stops with exit 4 on drift. Pass `--skip-rule-check` only for a deliberate A/B on a drafted set.
The check reads `KRONYX_RULES_TOKEN` from `.env.eval`. The eval job sends the same key for its rule-set pull
(the job file, never the results copy), so the runs load the set the check compared.

A publish may only raise the version (`publishRuleSet` refuses anything lower or equal).

## History

- **v8:** the set with the seven `shellPatterns`, including the `role.read`, `role.search` and `role.echo`
  command-role entries.
- **v10 (2026-12-26):** published with hash `d470ef56b0fd66cf`, by an admin key. Adds the nemotron-3.5
  thinking and output-reserve settings that v9 lacked. The publish needed `KRONYX_RULE_ADMINS` (the admin
  uid) in `backend/.env`; it was unset until 2026-12-26.
- **v9:** the three unix role entries removed; read, search and echo now come from the capability table.
  The set still has `role.program-run` and the redirect, `tee` and exit-echo patterns. Published hash
  `42bc36fe2eace150`.

Runs classify unix commands correctly even against a set that lacks those entries, because the table roles
are always added (`configureShellPatterns` in `src/harness/tools/shellPlan.ts`).
