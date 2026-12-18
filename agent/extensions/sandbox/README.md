# Bash jobs

Direct `bash` and codemode `await tools.bash({...})` use the same Pi tool and sandbox policy. `waitSec` controls how long to wait in the foreground (default 30 seconds, range 0–240). Use `0` to background immediately. `timeout` is a separate execution deadline, with no default. An optional `uiLabel` names the activity below the editor.

- A foreground result has Pi's normal output fields plus `status: "completed" | "failed"`. Escape cancels foreground execution.
- Expiry or submitted steering returns `{status: "running", id}`. Follow-ups and extension notifications don't release waits. Only the command continues, not the codemode script. Always await launch.
- Completion reports automatically, including when Pi is idle. Don't poll. In codemode, `tools.jobs__list({})` lists session jobs without output. `tools.jobs__inspect({id})` returns a snapshot (last 100 lines / 8192 characters, and Pi's full output path when available). Shorter output that didn't trigger Pi's file capture may have only a tail.
- `tools.jobs__wait({id, waitSec})` waits for a final snapshot without consuming it. Expiry or steering returns the running ID; cancelling the wait doesn't stop the command. An active waiter receives the result instead of a notification. `tools.jobs__stop({id})` cancels explicitly and silently.
- The jobs map is in memory only. Session shutdown, switching and reload cancel running commands and discard history. Stop commands before switching sandbox modes. User `!` commands aren't jobs.

## AWS

Set `awsProfile` on `bash` for AWS CLI, SDKs or DuckDB S3 with `credential_chain`. `awsRegion` optionally overrides the configured region (fallback `us-west-2`). Configure approved read-only profiles in `~/.pi/agent/aws.json` (gitignored; keep in sandbox `denyWrite`):

```json
{ "allowedProfiles": ["my-account/ReadOnly"], "region": "us-west-2" }
```

Granted runs outside the sandbox. A per-command loopback IMDSv2 server stays available through background execution and closes on exit. Credentials aren't refreshed during the command. Never dump credentials or the environment: Pi's own output files contain raw command output. No additional logs or output files are created by the job manager.
