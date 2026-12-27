# Named workflows from trusted plugins on Codex

The common adapter and CLI accept `Workflow({name,args})` alongside `Workflow({scriptPath,args})`.
A call must select exactly one source selector. This is an explicit caller route; installation does
not register or intercept native tools. Native Workflow remains first choice, and a call already
attempted natively must never be retried through this runner.

The host supplies existing canonical absolute `trustedPluginRoots`. These are reviewed plugin roots;
trust applies to the sources in those roots. A root is not a skill directory or marketplace directory.
Each root's `.claude-plugin/plugin.json` establishes its namespace. Exactly one trusted root must match
the requested namespace. The resolver reads the direct `.js` files in that plugin's `workflows/`
directory and selects the unique literal `meta.name` matching the local part of the qualified name.
A source filename need not match its metadata name. No per-caller name allowlist or separate Codex
registration file is required. The qualified name is `<plugin namespace>:<source meta.name>`.

Root, manifest directory/file, workflows directory and direct source files must be canonical and
symlink-free. Named manifest/source reads use the validated regular-file handle, check file identity
before and after reading, and reject replacement or invalid UTF-8. The selected source is rechecked
against its admitted file identity and exact bytes. These checks do not create an atomic snapshot of
the ancestor directories. Invalid namespaces or source names, ambiguous plugin identities, duplicate source
metadata names, missing names and changed source bytes fail before an execution agent is dispatched.
The request journal records the resolved name, plugin root, source path and source hash. The common
runtime still validates source syntax, declared requirements, model mappings, options and host limits.
Each invocation resolves its catalog once and keeps that snapshot through adapter classification and
execution. Host-bound update arguments retain the selected source identity. The selected source is
read again and checked against the snapshot before execution; later calls resolve the current catalog.
Name discovery does not certify that a caller's graph or required capabilities are supported.
Sources remain trusted code; these checks do not turn Node VM into a hostile-code sandbox.

Both selectors preserve the source result, including `resumable` and `next_args`, without rewriting
fields. Caller contracts decide how to interpret that result and continue. Native `resumeFromRunId`
is unsupported; a returned native resume hint cannot enable it. Sources with explicit quiescent
checkpoints may use the common runtime `checkpoint`/`resume` protocol under its existing identity,
dependency, freshness and single-use rules; see [runtime README](README.md#explicit-checkpoint-and-continuation).
The old runDir is never reused. CLI `completed` means the source returned normally; source-specific
statuses remain inside `result`. A host deadline or agent-count violation still fails the entire run
and cannot be converted into a source continuation.

`pipeline` waits for every item and maps callback exceptions to null, retaining input order. Host
configuration and resource failures remain fatal outside that callback path. Schema validation uses
the original source schema; SDK structured output travels in the existing JSON-string envelope.

## skill-creator request

`skill-creator:skill-creator-build` and `skill-creator:skill-creator-review` resolve the skill-creator plugin's
`workflows/build_skill.js` and `workflows/review_skill.js` by their literal metadata names. The trusted root is
the skill-creator plugin root (not this workflow plugin), and `args.skillDir` is
`<skill-creator plugin root>/skills/skill-creator-best-practices`. Read the
caller SKILL.md first: it runs `scripts/select_runtime.js` before every call, and its selection decides whether
a runner request is made at all. `review` / `audit` are runnable when the caller first prepares a bounded
frozen snapshot and passes its ready receipt through the selector; every finder/refuter reads that snapshot,
and the caller verifies the receipt again after the run before trusting the result. The runner does not create
or verify the snapshot itself. `audit` uses the caller's shared criteria reference and does not depend on a
Claude-only skill.

`update` is runnable only through a host configured with a bound `updatePolicy`, plus the same snapshot proof.
The update authority checks key on the literal metadata name `skill-creator-review`, so a named request reaches
the same updatePolicy binding, staging and checkpoint restrictions as a scriptPath request. Do not pass
`args.stagingDir`; the host updatePolicy selects staging. Update writes remain scoped to the host-selected staging
directory and are returned as a hash-bound action package for caller approval and application.

For `review` and `update`, pass `uncheckedItems` as an array of `{id, item}` objects from the caller's quick validator; pass `[]` when it reports no unchecked items. For `audit`, omit the `uncheckedItems` property entirely: audit runs only the prompt-audit lens and does not evaluate delegated unchecked items. `promptAuditExpected` is a separate boolean describing whether the shared prompt-audit criteria should be available; it does not select audit mode.

Configure an explicit `modelMap` for the labels the source passes (`sonnet` for review/audit; `opus` and `sonnet`
for update; create drops only the hints listed in its portability declaration). Persona approval, saving, result
verification and update application remain owned by the caller.

```json
{
  "name": "skill-creator:skill-creator-review",
  "trustedPluginRoots": ["<skill-creator plugin root>"],
  "args": {
    "skillDir": "<skill-creator plugin root>/skills/skill-creator-best-practices",
    "mode": "review",
    "target": {"skillPath": "<canonical target>", "scope": "full"},
    "snapshot": {"...": "review-snapshot.mjs prepare output"},
    "uncheckedItems": [{"id": "verifier-path", "item": "verify that the requested checks were actually run"}],
    "promptAuditExpected": true
  },
  "modelMap": {"sonnet": "<explicit Codex model>"},
  "requirements": ["read-only", "fresh-thread"],
  "limits": {"...": "selector runner_limits, unchanged"},
  "runDir": "<new external run directory>"
}
```

For `mode: "update"`, the caller must use the host API configured with `updatePolicy`; request JSON alone cannot
authorize the staging write. The selector's `--update-policy-bound` flag proves only that host binding exists;
the runner still validates the exact target, capability and staging relationship before dispatch.

## One-agent live probe

`node named-smoke.mjs <new absolute external artifact directory> <explicit Codex model>` prepares a
reviewable request and a small trusted temporary plugin. Run its request with the CLI above. Verify
both `result.contents` and the actual `marker.txt` equal `named-workflow-ok` plus one newline; keep
request, stdout, journal and file hash as evidence. This verifies named lookup, SDK transport and
writing W. It is not a live run of any production source. The helper does no inference itself and does not
modify the installed plugin or production sources.
