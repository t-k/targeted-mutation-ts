## 対象ファイル
ts/bin/tmt.mts, ts/src/{e2e,analysis,operator-analysis,change-undone,doctor,config-schema,project-config,scope,checkpoint,cli-output,explain,vitest}.mts
## PICT
必須の組み合わせ: e2e.seed.tsv
Exercise report status, bail and selection. Existing runner tests cover shared verdicts. Check cache errors, doctor detection, both profiles, flags and baseline reuse, multiple targets, config and file forwarding, CLI rejection, duplicate identities, noisy stdout, unstable outcomes and cache hints separately.
## TLA+
not_applicable: Uses the existing serial trial loop and process supervisor without changing concurrency or retries.

Mutation follow-up: check agreement between run status, exit code and selected test outcomes, including a failure without bail.

R1 review checks in ts/src/e2e.mts, ts/src/analysis.mts, ts/src/doctor.mts and ts/bin/tmt.mts extend the existing parser and CLI tests. Include selected timeouts and isolated interruptions in the table. Check bail with a second failure separately. Verify report-1, run and serial errors, project-local output, telemetry, nested config, omitted files, cache advice, stem matching and spec rejection. No trial scheduling changes.
Check gitignore advice before cache creation as well as with an existing cache.
Update the operator-analysis CLI assertion for the complete runner list.
