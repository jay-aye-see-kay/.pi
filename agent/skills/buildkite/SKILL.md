---
name: buildkite
description: Inspect Culture Amp Buildkite builds, diagnose CI failures, wait for a build or step to pass or fail, and retrieve artifacts. Prefer read-only Buildkite MCP in codemode.
only-on-hosts: ["jrose-04LCLG"]
---

Use `api("mcp__buildkite")` for discovery. Set `org_slug: "culture-amp"`, `pipeline_slug` and **string** `build_number`. Check `r.isError` before reading `r.structuredContent ?? JSON.parse(r.content[0].text)`. Filter before returning results; don't print signed URLs.

- `list_pipelines` accepts `name`. `list_builds` filters by branch, commit, state and date; pin the intended build number before waiting.
- `get_build_failure_summary` gives failed jobs and log tails together. Follow up with `search_logs` (reverse, limited matches with context). Check the actual failing command, not just the first error.
- `list_jobs` supports `step_key`, `state` and `include_retried_jobs: false`. Check pagination and distinguish soft failures. `get_build` doesn't include jobs.
- `list_artifacts_for_build` → `get_artifact` for small text files.

## Waiting

Use [wait.js](wait.js) in codemode instead of writing a polling loop. Pass a step **key**, not a label. Omit the third argument for the whole build.

```js
// @options: {"timeout_ms": 540000}
const wait = new Function('tools', await tools.read({path: '~/.pi/agent/skills/buildkite/wait.js'}))(tools);
return await wait(pipeline, number, stepKey);
```

Build: up to ten 45s server waits. `finished` can mean blocked; check `state`. Step: up to 20 checks 15s apart. All current shards must pass. On `inspect`, report the states and check retries, blocks and soft failures before drawing conclusions. Missing steps may not have uploaded yet. On errors or timeout, stop and report; don't automatically restart.

## CLI fallback

`bk` has a separate read-only token. Use it if MCP is unavailable, for long watches, raw logs or to save files locally:

```bash
bk build watch <number> -p <pipeline> --interval 15 --timeout 20m
bk build view <number> -p <pipeline> --json | jq -er '.state'  # watch exit 0 doesn't mean passed
bk job log <job-uuid> --agent  # or --no-timestamps for raw logs
bk artifacts download <artifact-id> -p <pipeline> --build <number>  # run in a scratch dir
```
