# context-edit

A Claude Code mod that lets Claude delete or shorten individual messages in its own context, instead of summarizing all of it. Port of the pi extension [`context-edit.ts`](../../agent/extensions/context-edit.ts), without that one's editing of inactive subagents.

- `context_get` exports the conversation to a private JSONL file, one message per line.
- `context_update` validates the edited file and queues it. It is applied when the turn ends.
- `/context-edit [instructions]` asks Claude to do an edit now.
- Claude gets a reminder every 100k tokens and at 85% of the window.

If an edit can't be applied, the conversation is left as it was. It never turns into a normal summary.

```sh
claude --plugin-dir ~/.pi/claude-mods/context-edit   # run it
claude plugin test ~/.pi/claude-mods/context-edit    # test it
```

## Worth knowing

- `$.session.compact()` must be called directly in the `turn.complete` hook. From a timer, or after a sleep, the engine skips the mod's own `session.compact` hook and runs a normal summary.
- Headless and SDK sessions (including cloud ones) refuse `$.session.compact()`, so there the mod runs `/compact` with a private marker that its hook recognises.
- Message IDs only last until the next compaction, and an edit is one.
- System reminders and slash commands aren't in the export. Rewriting a message that has an image drops the image.
