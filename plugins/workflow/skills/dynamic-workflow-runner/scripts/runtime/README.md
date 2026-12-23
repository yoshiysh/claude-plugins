# JavaScript workflow runtime — experimental opt-in

This is a new executable runtime, not the existing source-to-manifest bridge.
Existing skill routing is unchanged. Do not claim that installing this prototype
enables native Workflow interception or unchanged execution of every caller.
Explicit opt-in checkpoint/resume is limited to the new quiescent-boundary protocol;
historical runs cannot be resumed.

The [common adapter](ADAPTER.md) binds host settings once and accepts unchanged
`Workflow({scriptPath,args})` calls and `Workflow({name,args})` calls from trusted plugin roots.
See [named execution](NAMED.md) for namespace/source discovery, unchanged results and caller continuation. The one-shot CLI uses the same execution entry.
Its default context suppresses personal Memory while preserving Apps/plugin dependencies;
per-role inventories are optional, not required for every source.

## Contract

`Workflow({scriptPath,args}, hostOptions)` executes a trusted script in a separate
Node process. The first statement is a literal `export const meta = {name,description}`;
the remaining body supports top-level await and return. The parser removes only the
metadata statement by its AST source span, not regex or model translation. Names and
extensions are arbitrary. Imports and additional exports fail before execution.

The injected API is `agent(prompt,{model,effort,label,phase,schema,isolation})`, `parallel(thunks)`,
`pipeline(items,fn)`, `phase(title)`, `log(message)`, and `args`. As under native Workflow, `meta` is not
bound in the body; the runner reads it from the source outside the body. Agent results are text
or schema-validated JSON. Backend failures and invalid outputs become null. Ordered
fan-out retains nulls. Pipeline callback exceptions become null only after all items settle; host failures remain fatal. Configuration errors, resource limits and script exceptions
fail the entire run; catching an agent error cannot bypass host limits.

For structured results the SDK receives a fixed strict envelope `{json: string}`.
The original role prompt is retained as a prefix, followed by transport instructions
and the original JSON Schema. After parsing the envelope and its JSON string, the
runtime validates against the unchanged source schema. Optional properties remain
optional and additional properties are not silently forbidden. This is a transport
adaptation, not byte-identical SDK prompt forwarding; malformed envelopes fail without
retry. Text-only calls retain the original prompt and have no envelope.
SDK error events are drained before surfacing failure, and cancellation listeners
are detached when a turn ends, preventing later host aborts from hitting cleaned-up
SDK child processes.

This shape follows [Claude workflows](https://code.claude.com/docs/en/workflows).
No filesystem, shell, module loading or clock/randomness API is intentionally exposed
to the body. **Node vm is not a hostile-code security boundary. Only run reviewed,
trusted source.** Process separation is for lifecycle control, not an untrusted-code
sandbox. Worker permissions are independent of the JavaScript process.

## Install and verify without inference

In this directory run `npm ci --ignore-scripts`, then `npm test`.
Dependencies are pinned in package-lock.json. Tests use mock backends and real JS, except
`endpoint.test.mjs`, which runs the CLI bundled with the SDK against a local fake Responses
server. No test runs model inference.

## Explicit live execution

Create a JSON request containing `scriptPath`, `args`, a new `runDir`, and an explicit
worker `cwd`. Optional `model` and `modelReasoningEffort` select the default;
`modelMap` maps source model names to explicitly chosen Codex models. Entries are
either model ID strings or objects with `model` and optional `modelReasoningEffort`.
The optional source `effort` uses the accepted SDK values defined in
`models.mjs` and overrides the mapped or default `modelReasoningEffort` for that
call, including checkpoint/resume. Omission preserves host policy. Invalid efforts,
unknown source labels and malformed mappings fail before that agent is dispatched. Each call
logs `model.selected` with its requested label, target and effort. With no explicit
default, `host-default` is recorded; the actual host-selected ID is not inferred.
No Claude-to-Codex equivalence or target availability is implied.
`limits` accepts maxAgents, concurrency, timeoutMs, agentTimeoutMs and maxOutputBytes.
`agentTimeoutMs` bounds each backend call. An omitted value defaults to 80% of
`timeoutMs` for one-shot runs; checkpoint/resume preserves its previous whole-workflow
deadline behavior and defaults to `timeoutMs`. A timed-out agent is aborted, recorded as `agent.timeout`, and returns
`null` to the source so the source can preserve the missing observation and decide
whether a bounded retry is safe. The workflow-level `timeoutMs` remains fail-closed
for the whole run.
Optional `context` maps exact source labels to per-role settings and hash-pinned
reference inventories; read [the context contract](CONTEXT.md) when configuring it.
It does not change source syntax or provide a complete skill/tool allowlist.
Unknown request, host, backend, and limit fields are rejected, including legacy resume and
permission overrides. `requirements` may be declared in source metadata and/or the
host request; both are checked before run creation or agent dispatch. Default capabilities
are read-only and fresh-thread; explicit workspace configuration can add workspace-write
and worktree. Callers must declare
their needs, including capabilities hidden behind dynamically constructed options.
For the skill-creator caller, `review` / `audit` use a caller-prepared bounded, hashed
snapshot; the caller verifies that snapshot and its source inputs after the run before
trusting the result. The runner does not prepare or validate that snapshot. Its `update`
route still requires a host-bound `updatePolicy`, matching runtime capability,
staging-rooted phase-scoped writes, and a hash-bound action package. That caller applies
the package only after approval with its apply helper; a selector flag or capability
declaration alone does not authorize target writes. These are skill-creator's caller
requirements, not restrictions on generic sources' `args.mode` values.
As a conservative additional gate, literal option-shaped objects containing model,
label or schema and unsupported capability keys are rejected (literal isolation:
"worktree" is accepted only when the host provides worktree capability)
across the whole source, even in inactive branches. This may reject similarly shaped
domain data; it is not whole-program capability inference. Computed/indirect options
still require truthful requirements and retain runtime validation.
Run `node cli.mjs REQUEST.json --live --trusted-source`.

Default limits are two agent calls, two concurrent workers and 60 seconds. The
Codex SDK backend creates a fresh thread for each call, read-only, network disabled,
web search disabled, approvals never. It does not inherit this Desktop conversation.
The SDK uses its pinned CLI unless codexPathOverride is explicitly supplied.
Normal local Codex authentication/configuration applies unless an
[explicit endpoint](#explicit-inference-endpoint) is set; no credential is copied into
the source worker. Installed MCP tools and host policies need separate verification:
read-only filesystem settings are NOT an external-service write prohibition.
Do not use this adapter for workflows requiring tool allowlists or approval forwarding.

### Explicit inference endpoint

The host (adapter or CLI request) can send inference to a server that implements the
Responses API. `modelMap`/`model` choose the name sent to it:

```json
{
  "backend": "codex",
  "endpoint": { "baseUrl": "http://127.0.0.1:8080/v1", "apiKeyEnv": "LOCAL_LLM_KEY" },
  "modelMap": { "sonnet": "served-model-name" }
}
```

- `backend` accepts only `codex`, which is also the default.
- `baseUrl` is an absolute http(s) URL without userinfo, query or fragment; requests go
  to `<baseUrl>/responses`.
- `apiKeyEnv` is the **name** of the environment variable holding the key, never the key.
  Omit it to send no Authorization header. The value must be printable ASCII
  without spaces; otherwise the run is refused before `runDir` is created.
- Every agent must resolve to an explicit model; otherwise the run stops before that
  agent is dispatched.
- The runner does not retry a failed request or try another endpoint. Stored Codex logins
  are not used. Sandbox, approval and network settings are the same as without `endpoint`.

`request.json` records `backendPolicy.inference`: the base URL and variable name, or
`{"backend":"codex","provider":"openai"}` without `endpoint`. Checkpoint continuation
rejects a different value. The key variable is blanked in worker shells. With `apiKeyEnv`,
a failed agent records a fixed message plus, when known, the HTTP status, because server
text may echo the key. To find the server's reason, compare the `thread_id` of the
`thread.started` event in `events.jsonl` with the `thread-id` request header.

Known limits:

- If the server answers with a 3xx to another host, the CLI resends the request body
  there. Use only endpoints you trust.
- A shell startup file such as `~/.zshenv` that exports the key makes it visible to
  worker shells again.
- The CLI still attempts non-inference connections (for example `github.com` and
  `chatgpt.com`). Setting `apps` and `plugins` to `off` in [context](CONTEXT.md) reduces them.
- If a server echoes the key in an error, the CLI itself keeps that text in its session
  files under `CODEX_HOME`, outside `runDir`.
- While the endpoint is unreachable, the CLI waits for it, so the agent ends as
  `agent.timeout`. For HTTP 400 and 500 the CLI does not report the status.

### Explicit writable and isolated checkouts

The host's Codex backend `workspace` configuration accepts `mode` (read-only by default, or
workspace-write), plus `worktreeRoot` and `baseCommit` together. `workspace.mode` is a
host-side sandbox setting; the source-visible frozen `workspace.path` only identifies a
handoff directory and cannot change backend permissions. `worktreeRoot` must
be an existing absolute directory separate from the repository; `cwd` must be its
repository root, and `baseCommit` must be an existing full lowercase commit hash,
not a branch or HEAD. Host permission applies uniformly to all calls; source cannot
escalate it. Network/search remain disabled and approvalPolicy remains never.

With this policy, `agent(prompt, {isolation: "worktree", ...})` receives a unique
detached Git checkout at that exact commit. Other agents use the original cwd.
Dirty/untracked parent files are not copied. Source owns artifact transfer between
workers; checkout isolation does not prevent reading absolute paths elsewhere.
Only use trusted repositories: disabling Git hooks does not disable checkout filters.
Worktrees are preserved after success, failure or cancellation; no automatic cleanup,
merge, reset or retry occurs. Events record allocated/ready paths and baseline, and
request.json records the canonical backend policy. Setup Git commands have their own
10-second timeout; setup precedes the workflow execution deadline.

When `backend.prepare()` supplies an absolute `cwd`, the runtime creates one retained
workspace at `<cwd>/dynamic-workflows/workspace/<workflow-slug>/<run-id>` and exposes
its frozen `{path}` object to the source as `workspace`. All ordinary agent calls in
that run can use the same directory. The source VM has no filesystem API and cannot
create files itself. It can ask an agent/tool with host sandbox permission to write
role-specific ordinary files, then pass each agent only the paths it needs; the runtime
does not copy file contents into prompts or enforce role-level filesystem ACLs. Write
access depends on the host sandbox configuration. Agents that can access the workspace
can read other files there. `workspace-write` plus per-agent worktree isolation is rejected
before SDK dispatch because the shared directory is outside the isolated checkout.
Workspaces are retained after success, failure and cancellation. In this repository,
`.gitignore` excludes matching nested workspace directories under this checkout; that
rule does not affect workspaces created in arbitrary external repositories. Actual
Codex SDK live smoke on PR head `8121b554` used `@openai/codex-sdk` 0.153.4: one agent
wrote 40 bytes to `workspace.path/probe.txt`, and the runtime completed. This verifies
the write handoff only in that environment, not general sandbox isolation or full caller
role execution. The snapshot's 32 MiB content cap and manifest limits apply only when
a snapshot is taken or validated; they are not write-time quotas. Retained workspaces
have no aggregate quota or automatic pruning.

Writable SDK options and the rejection of workspace-write plus worktree isolation also
have mock-backed tests with real Git checkouts. Do not infer general sandbox isolation
from the live smoke or mocks.

`request.json`, source.txt and events.jsonl contain source/args hashes, phases,
task IDs, thread IDs, results, failures and completed-turn token usage. They may
contain private data; run directories/files use owner-only modes. Full tool outputs
are not relayed. The CLI emits only the terminal result. Await it through the host's
normal background process mechanism; no model-driven per-task polling is required.

## Explicit checkpoint and continuation

Reviewed source can add `await checkpoint('after-review')` at an actual engineering
boundary. It must have no pending agent calls. `phase()` remains informational and
does not become a checkpoint. An agent result alone cannot establish that all source
processing and parallel work at an engineering boundary has finished.

Enable the protocol with this host/adapter/CLI configuration (paths are illustrative):

```json
{
  "checkpoint": {
    "files": ["/absolute/reference.md", "/absolute/output.md"],
    "dependenciesComplete": true,
    "stopAfter": "after-review"
  }
}
```

Every listed file must already exist. List all source/worker reference files, external artifacts,
configuration and executable dependencies whose identity matters; the generated run workspace
is snapshotted and sealed separately by the runtime. Snapshot checks reject static symlinks,
special files and observed changes, but use pathname-based Node filesystem operations: they are
not a security boundary against hostile code or a same-user process concurrently replacing nested
workspace paths. An empty array is
an explicit declaration of no file dependencies, not automatic discovery. Completion
of this inventory and external evidence freshness remain operator responsibilities.
SDK calls require explicit model and reasoning selection and an explicit `environment`.
Custom backends must provide `resumeIdentity` or a stable `checkpoint.backendIdentity`,
and their `run()` resolution must mean that the backend operation and its child processes
are finished. Runtime code cannot independently certify a custom backend's side effects.

The named boundary durably seals the run and returns `{status:"checkpoint", ...}`.
To continue, use a **new** `runDir`, identical source, args, limits, dependency inventory
and backend settings, and add:

```json
{"resume":{"previousRun":"/absolute/previous-run","freshness":"verified"}}
```

The operator must actually recheck freshness before declaring `verified`. Keep
`checkpoint` configured; `stopAfter` may name a later boundary or be omitted to finish.
The consumed historical boundary is replayed without stopping again. CLI uses its usual
`--live --trusted-source` flags and reports top-level `status:"checkpoint"` when stopped.
No inference is dispatched until the entire historical control-flow transcript matches.
Successful results and original reply order are replayed; cumulative agent/output budgets
and the remaining execution deadline carry forward. Replay consumes deadline but does not
debit historical agent/output usage twice. This is not a token/billing hard cap.

Continuation claims a permanent, single-use `continuation.lock` in its predecessor.
The original evidence files are never appended or replaced. A failed continuation
consumes its predecessor too: do not delete the lock to retry unknown effects. A crash,
failed/null output, unsealed journal, changed input/artifact or identity mismatch cannot
be automatically resumed. There is no reconciliation override in this version.
See [protocol and verification boundaries](RESUME-DESIGN.md).

## Deliberate gaps / rollout gate

### Optional command environment preflight

Request `environment` accepts `path` (a PATH string of absolute, nonempty entries)
and a nonempty `requiredCommands` array of simple executable names. Include hook
dependencies explicitly when the host uses them. No platform-specific directory is
inserted automatically. The backend passes this PATH via per-instance
SDK `shell_environment_policy.set.PATH`; global configuration is never edited.
Missing executables fail before run creation and thread dispatch. Canonical executable
paths and the selected PATH are recorded in request.json backendPolicy.environment.
The check is repeated before dispatch, but does not prevent subsequent filesystem drift.

This is an executable-file lookup, not execution in the actual worker sandbox or a
proof of shell-startup/hook compatibility. Shell startup can still alter PATH; required
commands do not automatically enumerate hook dependencies. Omitting environment retains
host behavior and records host-default-unverified. No executable is run by preflight.
Per-role context suppression is opt-in and separately documented in CONTEXT.md.
Complete minimal injected context and a hard inner-turn token limit are not implemented.

- No transparent or arbitrary-crash resume. A reused run directory is rejected. Failed runs list
  in-flight task IDs; abort delivery does not prove external effects were rolled back.
  The read-only `checkpoint-audit.mjs` inspector and no-inference
  `rehearseCheckpoint` diagnostic can examine trusted, quiescent historical runs;
  neither grants permission to resume. Only new sealed checkpoints use the opt-in protocol.
- No live token hard cap: this SDK reports completed-turn usage, not a strict debit
  reservation. Agent count/deadline limits are not token or billing guarantees.
- No automatic retry, model substitution, per-agent tool allowlist, human approval
  forwarding, nested workflow support, native progress UI or caller auto-routing.
- Claude cache staggering and runtime implementation equivalence are not claimed.
- Runtime unit tests are not a live Codex or unchanged existing-skill E2E test.

First validate mock scheduling, error and resource behavior. Then perform exactly one
two-agent read-only live smoke with an explicit request and record usage. Only after
that evaluate one lightweight existing caller and design routing changes separately.
The SDK boundary is replaceable by an App Server adapter when finer-grained approval
and event handling is needed; see [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk).
