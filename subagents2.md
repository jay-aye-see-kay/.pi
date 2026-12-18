# Sub-agents v2

**Status:** Proposed design. Replaces the synchronous `agent/extensions/subagents/` implementation. The separate experiment for tracking agents launched from bash is not part of this design.

## What we're optimising for

The parent should be able to delegate work, keep talking to the user, and **end its turn knowing that results will wake it up**. It should also be able to use a child as a function inside a code mode script. These are different ways to deliver the result of the same execution, not two kinds of agent.

Keep the default experience quiet. Give the model a short final report and the ability to investigate further, not a stream of activity. Give the user a running/total count and accurate session cost. Reuse Pi's session files, message delivery, tool discovery and subprocess protocol rather than building a second harness.

## Model-facing interface

Register one `agents` namespace with `exposure: "codemode"`, typed inputs and structured outputs. No directly declared sub-agent tools. Include a short instruction in the parent system prompt, along these lines:

> Delegate independent work through `tools.agents` in code mode. Discover the API with `api("agents")`. Each agent starts with a fresh conversation, so give it a self-contained prompt. Always await `start()` or `resume()` to confirm launch. Agents run independently and report back automatically, even if you end your turn. Don't poll. Use `wait({ id })` only when a script needs the result directly.

No recursive delegation. Fresh and resumed children must neither receive this instruction nor be able to call the `agents` namespace, even by a known tool name in code mode. The existing extension sets `PI_SUBAGENT=1` on spawn and skips registration in the child. That's one implementation option, not a requirement. A numeric depth marker with a fixed maximum depth of one is also sufficient. No configurable recursion policy in v1.

### Eight functions

| Function | Contract |
| --- | --- |
| `start({ prompt, model?, thinking?, cwd? })` | Start a fresh persistent child session. One self-contained prompt, no separate goal or UI label. Default to the parent working directory and the configured recommended model. |
| `resume({ id, prompt, model?, thinking? })` | Run another turn in an inactive child session. Preserve its working directory and inherit its model and thinking level unless overridden. New work is allowed, not just questions. |
| `wait({ id })` | Return the current or most recent execution's result. Wait only if it's still running. Reading a result doesn't consume it. |
| `list()` | Return `{ agents }` summarising this parent's live and historical children, including after a restart. No transcripts. |
| `inspect({ id, limit?, truncate? })` | Return current or last known state, recent activity and identifiers for deeper investigation. Works for live and persisted sessions. |
| `steer({ id, message })` | Queue guidance for a running child through Pi. Report acceptance, not compliance. This does not interrupt a hung command. |
| `stop({ id })` | Cancel active work, shut down the process and retain its session. Never delete history. |
| `models({ showAll? })` | Return `{ defaultModel?, models }`. Default to curated recommendations and descriptions. With `showAll: true`, list all models available through configured providers. Include supported thinking levels where known. |

Recommendations are not an allowlist. Accept any available `provider/model` ID without editing extension configuration. Validate explicit model and thinking choices against Pi rather than silently substituting another model. Keep existing `sub-…` session IDs as the public handles. Validate IDs and resolve them through the owning parent's sessions, never as arbitrary file paths. Unlike v1, no cross-parent lookup or resumption.

Both `start()` and `resume()` return `Promise<{ id: string }>` once the child accepts the prompt. Reject invalid requests and launch failures directly. The ID identifies a session, not a result. Only one run may write to that session at a time. Before acceptance, cancelling a launch must clean up the partial child; after acceptance work continues independently. Bound startup with a timeout.

Limit each parent runtime to **eight concurrent child processes**. Reserve a slot synchronously before async launch work for both start and resume, counting starting as well as running children. Release on launch failure or process exit. Reject excess calls immediately, no queue: tell the caller that existing agents are unaffected and to use `list()` or `wait()` before launching more.

`wait()` returns `Promise<AgentResult>`. Scripts should never have to parse a text footer:

```ts
type AgentResult =
  | { id: string; status: 'completed'; result: string }
  | { id: string; status: 'failed'; error: string }
  | { id: string; status: 'cancelled' }
  | { id: string; status: 'interrupted' }
```

### Delegation

```js
const agent = await tools.agents.start({
  cwd: 'worktrees/backend',
  prompt: 'Investigate the failing tests. Report the cause and evidence; do not edit files.',
})
return agent
```

The extension owns the process once launched. A later script can use the ID or rediscover it with `list()`. Pi's `store()` and `load()` can hold IDs, but never live promises or process handles. A successful launch must not depend on a code mode worker staying alive or its store writes committing.

### Composition and retrieval

```js
const launches = await Promise.allSettled(files.map(file => tools.agents.start({
  prompt: `Review ${file} for correctness. Return a short list of findings.`,
})))
return Promise.all(launches.map(async (launch, i) => ({
  file: files[i],
  review: launch.status === 'fulfilled'
    ? await tools.agents.wait(launch.value)
    : { launchError: String(launch.reason) },
})))
```

A script can wait immediately, in a later invocation, or not at all. A completed result remains readable even after notification or parent restart. After `resume()`, the same ID refers to the new work; earlier answers remain in the session history. Cancelling a wait releases only the caller, never the child. Use `stop()` to cancel work explicitly.

## Execution and isolation

Use **one Pi RPC subprocess per run**. Start `pi --mode rpc` in the chosen working directory with the normal CLI configuration, session directory, session ID, model and thinking options. Subscribe before prompting. Use Pi's exported protocol types and a small transport wrapper if its `RpcClient` cannot answer extension dialogs. Drain stdout continuously, bound diagnostic output and handle unexpected process exits.

Why not in-process SDK sessions? The sandbox extension uses `process.cwd()`, a shared `SandboxManager` and process-level lifecycle assumptions. Separate processes also preserve independent environment flags, CLI resource discovery, built-in code mode and MCP setup, and code mode worker capacity. The startup overhead is an acceptable trade for now.

Use `prompt`, `steer` and `abort` rather than implementing another control protocol. Check the prompt disposition: a handled command may not start a run. Treat `agent_settled`, not the first `agent_end`, as the normal completion boundary; retries, compaction and queued work can follow `agent_end`. Use only the final response of this run, never an earlier answer or intermediate commentary. A successful response with no text has an empty result; distinguish provider failures, cancellations and interruptions. Capture the final answer, close stdin for orderly shutdown, and reap the child. On explicit stop, clear pending input before aborting so queued guidance cannot restart work. Bound shutdown and escalate if a process won't exit. Resume starts a new process against the existing session, not a pool of idle workers.

### Working directories and permissions

- Allow the parent's current directory or a descendant only. Resolve relative paths against the parent, canonicalise both paths, check containment by path components and require an existing directory. Reject sibling paths, parent traversal and symlinks escaping the root. Recheck the saved directory on resume.
- This supports an orchestrator in a bare checkout delegating into worktrees physically below it. Start Pi **in** the target directory so project instructions such as `AGENTS.md` and applicable project resources come from there. Respect Pi's project trust decisions; don't automatically trust a target because it's a descendant.
- Containment alone is not sandbox enforcement. The custom sandbox independently reads `<cwd>/.pi/sandbox.json`. A child must not gain permissions simply by choosing a more permissive directory. Verify effective policy before allowing work and fail closed if the required sandbox is disabled, unavailable or fails to initialise. The current bare-bash fallback is not acceptable for children. For v1, use the parent's project sandbox configuration rather than loading a descendant's overrides. The child still loads its own Pi project instructions. Require an explicit sandbox-ready signal over RPC before sending the prompt.
- RPC reports `ctx.hasUI === true`. Explicitly cancel permission dialogs and other blocking UI requests by ID, including during startup. Don't let a child hang waiting for a nonexistent UI or grant access automatically. Forwarding permission requests to the parent can be added later.

## Lifetime and delivery

A launched agent belongs to the parent Pi runtime, not a turn or script. Ending a turn, receiving user input, compacting, pressing Escape or losing a script does not stop it. When Pi cancels a pending `wait()`, unregister that waiter. Normal wake-ups still apply.

On `session_shutdown` (switch, reload or exit), suppress delivery, cancel timers and shut down children. Never send a late result into a different parent session.

Use one shared completion promise per live run and a count of active waiters. When a run finishes, retain its outcome and resolve all active waiters. If nobody is waiting, push the final answer or a concise failure diagnostic. Explicit stops resolve waiters as cancelled without a separate notification. Keep intermediate logs, recoverable errors and usage statistics out of the parent context.

Notifications are best effort. If a result was already queued just before a script called `wait()`, the parent may see it twice. Accept that race rather than adding acknowledgement or deduplication machinery.

```xml
<subagent-result id="sub-8caf312a" status="completed">
The test fixture reuses a temporary directory across parallel runs. …
</subagent-result>
```

Use `pi.sendMessage` with a custom message, `display: false`, `triggerTurn: true` and `deliverAs: 'steer'`. Pi can start an idle parent or queue delivery after the current turn's tools, before the next inference. Don't impersonate user input. No batching, polling, wake-up suppression after Escape, or custom mailbox. Verify simultaneous completions aren't lost when the first one starts an idle parent.

### Warning signals

Initially implement just one: **a background child's bash tool call has been running for five minutes**. Include nested bash calls inside code mode. Start a timer on tool execution, clear it when the call or run ends, and notify at most once per call. A long but productive run isn't grounds for a warning. Use the same delivery mechanism as results; never automatically interrupt or terminate work.

```xml
<subagent-warning id="sub-8caf312a">
A bash command has been running for 5 minutes. If this is expected, do nothing.
Otherwise, investigate with tools.agents.inspect().
</subagent-warning>
```

Other signals, such as unusually high token usage, can follow if there's evidence they're useful. No general warning framework yet.

## Observability and recovery

**Pi session files are the durable record.** Keep `~/.pi/agent/subagent-sessions/<parent-session-id>/` separate from ordinary `/resume` discovery. Prefer native `parentSession` metadata pointing to the parent session file for new children. Verify this works with the chosen CLI startup path and AgentsView before removing legacy `branchedFrom` handling. Existing children must stay discoverable.

Keep only live process state, timers and lightweight summaries in memory. Merge these with persisted children on demand. Use Pi history for live and historical inspection alike, supplemented by active calls not persisted yet. Don't mirror transcripts. Include nested code mode activity where Pi records it; nested outputs and arguments may be unavailable. Avoid a separate task database or dependency on AgentsView indexing for recovery.

### Summary, inspection and results

- `list()` returns ID, `prompt` (whitespace collapsed, at most 120 characters), status, model, working directory, elapsed time, turn count and current tool/duration where known. No activity or results.
- `inspect({ id, limit = 10, truncate = true })` returns the same summary metadata (including `prompt`), the session file and AgentsView identity, and an `activity` array. Prefer saved Pi history for completed agents. Don't invent timing or success when evidence is missing.
- `wait({ id })` always returns the full recorded result without additional truncation.

`limit` selects the **most recent** N activities, returned oldest to newest. Each assistant message or tool call counts as one activity. `limit: 0` returns an empty activity array. A running call is one entry, updated when it finishes.

```ts
type Activity =
  | { message: string }
  | {
      tool: string
      args: Record<string, unknown>
      status: 'running' | 'completed' | 'failed' | 'cancelled'
      durationMs?: number
      output?: string
    }
```

`message` is assistant commentary, not private reasoning. `durationMs` is elapsed time for a running call and total duration for a finished one, when known. `output` holds either successful output or error text; omit it until available. No separate `type`, `error` or `truncated` fields.

With `truncate: true`, cap each text field at 120 characters, including a trailing `…` when shortened. Apply this recursively to string values in `args`, preserving objects and arrays. This limits individual fields, not total response size. With `truncate: false`, return the same shape with no additional truncation beyond what Pi recorded. `limit` still applies, so scripts can fetch a recent window and filter it before emitting anything to the model.

### Crash recovery

- After a child crash or a parent restart, the parent must be able to **find, inspect and resume** persisted children, including ones it never received a completion notification for. Mark unfinished or ambiguous runs `interrupted`, not `completed`. An interrupted tool may already have changed files.
- Verify abrupt parent death closes down children and prevent concurrent writers if an orphan survives. Don't assume an empty in-memory map proves that a session is safe to resume. Confirm what Pi persists around interrupted calls; use minimal Pi custom entries if needed to disambiguate lifecycle state.
- Recovery is explicit. Don't automatically rerun prompts, repeat side effects or replay old notifications. Work that was never written to disk cannot be recovered.

### Human-facing UI and accounting

Show a small footer count such as `🤖 2/5` (running / total child sessions for this parent; resuming a child doesn't increment the denominator). No live transcript dashboard. Use AgentsView for detailed human inspection.

**Total session cost including children is required, but implement it last.** Prefer `pi.appendUsage()` for newly incurred child usage, including failed and cancelled runs. Don't reattribute history on resume. Verify Pi footer and session totals after restart, and check AgentsView for double-counting when it aggregates children independently.

## Implementation and acceptance checks

1. **RPC and sandbox:** launch and resume a single child, test steering and cancellation, and verify startup failures are visible. Test target-directory instructions, denied paths, permission dialogs, sandbox initialisation failure and prevention of recursive delegation through code mode.
2. **Code mode API:** check discovery, structured results, model selection outside the curated list and parallel launch and composition. Test simultaneous launches beyond eight, slot release on failure, launch timeout/cancellation, cross-parent rejection, nested tool inspection, repeated reads, retrieval after restart and waiting on the same ID after resume.
3. **Background delivery:** test idle wake-up, busy steering, Escape, simultaneous completions, explicit stop, crashes and the one-shot warning for direct and nested bash calls. Verify active waiters receive results instead of a push, cancelling a wait leaves the child running and restores automatic notification, and no result crosses parent sessions.

4. **Recovery and UI:**
   - Start a background child and let it persist some history. While the **child** is executing a long-running tool, abruptly kill only the **parent Pi process**, bypassing graceful shutdown. Restart Pi and reopen the same parent session. No work should restart automatically.
   - Without supplying a remembered child ID, use `list()` to rediscover the child and `inspect()` to read its saved history. Don't report unfinished work as successful. If the original child is still alive, a resume attempt must not open a second writer. Verify the old process exits or that resume is refused until it does.
   - Once the original child has exited, call `resume()` with a new prompt. Verify it continues the same child session, in the original directory, with access to the saved conversation, and delivers one new result. Don't replay the interrupted command automatically.
   - Separately, kill only the child. Verify the live parent receives one failure notification and can inspect and resume the same session. Also test `/reload`, session switching, legacy sessions, AgentsView lineage and footer counts.
5. **Accounting:** validate usage attribution and resume behaviour. Run `tsc --noEmit` from `agent/extensions/` throughout.

## Deliberately deferred

- Context forking and prompt-cache reuse. Revisit if self-contained briefs become a bottleneck; copying history alone doesn't establish a cache hit.
- Background shell commands, background code mode scripts and a generic task interface. Generalise only once there's another real consumer.
- Parent-mediated permission prompts, schema-constrained child answers, a standalone wait-for-any tool, notification batching and additional warnings.
- Detached workers, automatic restart, elaborate orchestration primitives and a bespoke monitoring UI.

## References

Pi 1.10.0: [RPC lifecycle](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/rpc.md), [RPC UI](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/rpc-extension-ui.md), [extensions](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md), [code mode](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/codemode.md), [session format](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/session-format.md).

Design references: [OpenCode v2 background reports](https://github.com/anomalyco/opencode/blob/e13b2189/packages/core/src/session/execution/subagent-report.ts), [pi-subagents tool reference](https://github.com/nicobailon/pi-subagents/blob/f20348e9f7bc4aebd7646b7371714db10826cf24/docs/tool-reference.md), [AgentsView Pi parser](https://github.com/kenn-io/agentsview/blob/b2e5503/internal/parser/pi.go).
