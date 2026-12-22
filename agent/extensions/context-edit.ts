import {
  estimateTokens, SessionManager, type ContextEditEntryDraft, type ContextEditableContent,
  type ExtensionAPI, type ExtensionContext, type ProjectedSessionEntry, type ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { Type } from "typebox";

const guidance = `Use api("context") in codemode for selective context editing. Prefer finishing work over housekeeping. Consider a substantial edit when changing direction, replanning or leaving a large investigation behind. Preserve requirements, decisions, rationale and unresolved questions. Small edits rarely justify invalidating the prompt cache from the first change onward.`;
const namespace: ToolNamespace = {
  name: "context", description: "Edit your working conversation or an inactive child's without changing raw history.",
  instructions: `${guidance} Inspect metadata first (jq -s 'sort_by(-.tokens)[:10][]|{id,role,tokens,toolName}'); don't read the whole snapshot back. Edit the returned file in place. Delete lines or replace content with text. Keep order, IDs, metadata and readOnly rows. Keep tool calls and results together; shorten large results instead of deleting one side. Opaque blocks may be retained or removed, not rewritten.`,
};
const summaryType = "context-edit-summary";
type Message = ProjectedSessionEntry["messages"][number];

// Export only conversation content, not system instructions, usage, provider signatures or tool details.
function project(entries: ProjectedSessionEntry[]) {
  return entries.flatMap(({ sourceEntry, messages }) => messages.flatMap(message => {
    if (message.role === "system" || (message.role === "bashExecution" && message.excludeFromContext)) return [];
    const readOnly = !("content" in message);
    const content = "summary" in message ? message.summary : message.role === "bashExecution"
      ? { command: message.command, output: message.output } : typeof message.content === "string"
      ? message.content : message.content.map((block, index) => {
        if (block.type === "text") return { type: block.type, text: block.text };
        if (block.type === "toolCall") return { type: block.type, id: block.id, name: block.name, arguments: block.arguments };
        return { type: block.type, index };
      });
    const row = {
      id: sourceEntry.id, role: message.role, tokens: estimateTokens(message), content,
      ...(readOnly ? { readOnly: true } : {}),
      ...(message.role === "toolResult" ? { toolCallId: message.toolCallId, toolName: message.toolName } : {}),
      ...(message.role === "custom" ? { customType: message.customType } : {}),
    };
    return [{ row, message }];
  }));
}
type WorkingSet = ReturnType<typeof project>;
const total = (items: WorkingSet) => items.reduce((sum, { row }) => sum + row.tokens, 0);

function replacement({ row, message }: WorkingSet[number], value: unknown): ContextEditableContent {
  const bad = () => new Error(`${row.id}: use nonempty text or original blocks in order; keep tool calls intact`);
  if (typeof value === "string" && value.trim()) {
    if (message.role === "assistant" || message.role === "toolResult") value = [{ type: "text", text: value }];
    else return value;
  }
  if (!Array.isArray(value) || !value.length || !("content" in message)) throw bad();
  const original = message.content;
  let cursor = 0;
  const blocks = value.map(block => {
    // Reuse unchanged blocks, including provider signatures not written to JSONL.
    if (Array.isArray(row.content) && Array.isArray(original)) {
      const index = row.content.findIndex((old, i) => i >= cursor && equal(old, block));
      if (index >= 0) {
        cursor = index + 1;
        return original[index];
      }
    }
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      return { type: "text" as const, text: block.text };
    }
    throw bad();
  });
  if (message.role === "assistant" && message.content.filter(b => b.type === "toolCall").length !==
      blocks.filter(b => b.type === "toolCall").length) throw bad();
  return blocks as ContextEditableContent;
}

function readSnapshot(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Expected a regular JSONL file");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function plan(items: WorkingSet, jsonl: string) {
  const rows = jsonl.split("\n").flatMap((line, i) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; }
    catch { throw new Error(`Invalid JSON on line ${i + 1}`); }
  });
  if (!rows.length) throw new Error("Empty snapshot; keep at least one message");
  const edits: ContextEditEntryDraft[] = [];
  const pairs = new Map<string, number>();
  let next = 0, removed = 0, saved = 0;
  for (const item of items) {
    const { row, message } = item;
    const edited = rows[next]?.id === row.id ? rows[next++] : undefined;
    if (edited && equal({ ...edited, tokens: row.tokens }, row)) continue;
    if (row.readOnly) throw new Error(`Keep readOnly entry ${row.id} unchanged`);
    saved += row.tokens;
    if (!edited) {
      removed++;
      if (message.role === "assistant") for (const b of message.content) {
        if (b.type === "toolCall") pairs.set(b.id, (pairs.get(b.id) ?? 0) + 1);
      }
      if (message.role === "toolResult") pairs.set(message.toolCallId, (pairs.get(message.toolCallId) ?? 0) - 1);
      edits.push({ type: "context_edit", targetId: row.id, replacement: null });
    } else {
      if (!equal({ ...edited, content: row.content, tokens: row.tokens }, row)) throw new Error(`Only edit content of ${row.id}`);
      const content = replacement(item, edited.content);
      saved -= estimateTokens({ ...message, content } as Message);
      edits.push({ type: "context_edit", targetId: row.id, replacement: { content } });
    }
  }
  if (next !== rows.length) throw new Error(`Unknown, duplicate or reordered entry at row ${next + 1}`);
  for (const [id, delta] of pairs) if (delta) throw new Error(`Remove tool call ${id} and its results together`);
  if (!edits.length) throw new Error("No changes to apply");
  return { edits, removed, modified: edits.length - removed, saved };
}

type Summary = { id?: string; removed: number; modified: number; tokensBefore: number; tokensAfter: number; snapshotLeaf: string | null };
type Snapshot = { id?: string; owner: string; leaf: string | null; path: string; items: WorkingSet };
function check(snapshot: Snapshot, entries: ProjectedSessionEntry[]) {
  const current = project(entries);
  if (!equal(snapshot.items, current.slice(0, snapshot.items.length))) throw new Error("Context changed; get a fresh snapshot");
  return total(current);
}

function registerContextAwareness(pi: ExtensionAPI): void {
  let peak = 0;
  let falling = false;
  let warnedCapacity = false;

  pi.on("context", (event, ctx) => {
    const usage = ctx.getContextUsage();
    if (usage?.tokens == null || !usage.contextWindow) return;
    const { tokens, contextWindow } = usage;
    const fraction = tokens / contextWindow;
    // Re-arm after a meaningful reduction, without announcing milestones on the way down.
    if (tokens > peak) falling = false;
    if (falling || peak - tokens >= Math.min(100_000, 0.15 * contextWindow)) {
      falling = true;
      peak = tokens;
      warnedCapacity = fraction >= 0.85;
      return;
    }
    const crossed = Math.floor(tokens / 100_000) > Math.floor(peak / 100_000);
    peak = Math.max(peak, tokens);
    if (!crossed && (fraction < 0.85 || warnedCapacity)) return;
    warnedCapacity ||= fraction >= 0.85;

    const reminder = [
      `[Pi context: ~${Math.round(tokens / 1000)}k / ${Math.round(contextWindow / 1000)}k tokens (${Math.round(fraction * 100)}%)]`,
      "Prioritise finishing the task. No action required.",
      fraction >= 0.85 ? "Near capacity; consider a substantial edit at a natural break to avoid auto-compaction."
        : tokens >= 300_000 ? "Consider an edit if replanning or changing direction." : "",
      "Small edits invalidate the prompt cache.",
    ].filter(Boolean).join(" ");
    // Only this request sees the reminder. Don't mutate history or the system prompt.
    return { messages: [...event.messages, { role: "user", content: reminder, timestamp: Date.now() }] };
  });
}

export default function registerContextEdit(pi: ExtensionAPI) {
  registerContextAwareness(pi);
  const snapshots = new Map<string | undefined, Snapshot>();
  let pending: { snapshot: Snapshot; edits: ContextEditEntryDraft[]; summary: Summary } | undefined;
  function discard(snapshot: Snapshot) {
    snapshots.delete(snapshot.id);
    rmSync(dirname(snapshot.path), { recursive: true, force: true });
  }
  pi.on("session_shutdown", () => {
    pending = undefined;
    for (const snapshot of snapshots.values()) discard(snapshot);
  });
  pi.on("agent_end", () => { pending = undefined; });
  pi.on("before_agent_start", event => {
    if (!event.systemPrompt.includes(guidance)) return { systemPrompt: `${event.systemPrompt}\n\n${guidance}` };
  });
  pi.registerCommand("context-edit", {
    description: "Ask the agent to refocus its working context [instructions]",
    handler: async (args, ctx) => pi.sendUserMessage(`Perform a selective context edit now using api("context"). ${args.trim()}`,
      ctx.isIdle() ? undefined : { deliverAs: "followUp" }),
  });
  pi.registerEntryRenderer<Summary>(summaryType, ({ data }, _, theme) => {
    if (!data) return undefined;
    const { id, tokensBefore, tokensAfter, removed, modified } = data;
    return new Text(theme.fg("accent", `✂ Context edited${id ? ` · ${id}` : ""}`) +
      ` · ~${tokensBefore.toLocaleString()} → ${tokensAfter.toLocaleString()} tokens · ${removed} removed · ${modified} rewritten`, 0, 0);
  });
  // Only the boundary can change the live agent's next request. Never replace the tail
  // containing the editing process, steering messages or other concurrent tool calls.
  pi.on("turn_end", (event, ctx) => {
    if (!pending) return;
    const { snapshot, edits, summary } = pending;
    pending = undefined;
    if (snapshot.owner !== ctx.sessionManager.getSessionId()) throw new Error("Session changed before context edit");
    const tokensBefore = check(snapshot, event.context.contextEntries);
    const saved = summary.tokensBefore - summary.tokensAfter;
    const data = { ...summary, tokensBefore, tokensAfter: tokensBefore - saved };
    return { entries: [...event.entries, ...edits, { type: "custom", customType: summaryType, data }] };
  });
  function child<T>(id: string, fn: (session: SessionManager) => T): T {
    // Request access synchronously, then run outside the bus so errors reach the tool.
    const request: { access?: <R>(id: string, callback: (file: string) => R) => R } = {};
    pi.events.emit("subagents:with-inactive-session", request);
    if (!request.access) throw new Error("Child access requires the subagents extension in a parent session");
    return request.access(id, file => fn(SessionManager.open(file)));
  }
  function result(data: object) {
    const text = JSON.stringify(data);
    return { content: [{ type: "text" as const, text }], structuredContent: JSON.parse(text), details: undefined };
  }
  pi.registerTool({
    name: "context__get", label: "context.get", namespace, exposure: "codemode",
    description: "Export active conversation as private JSONL. Replaces the previous snapshot for this target. Edit in place; return the same path to update. Token estimates exclude system instructions.",
    parameters: Type.Object({ id: Type.Optional(Type.String({ minLength: 1, description: "Inactive child ID; omit for self" })) }),
    outputSchema: Type.Object({ path: Type.String(), messages: Type.Number(), estimatedTokens: Type.Number(), contextWindow: Type.Optional(Type.Number()) }),
    async execute(_, params, _signal, _update, ctx) {
      const id = params.id?.trim();
      if (id === "") throw new Error("Expected a child ID or omit id for self");
      if (!id && pending) throw new Error("An edit is already queued for this turn");
      const capture = (session: ExtensionContext["sessionManager"]) => ({
        items: project(session.buildSessionProjection().entries), leaf: session.getLeafId(),
      });
      const { items, leaf } = id ? child(id, capture) : capture(ctx.sessionManager);
      const old = snapshots.get(id);
      if (old) discard(old);
      const path = join(mkdtempSync("/tmp/pi-context-"), "context.jsonl");
      snapshots.set(id, { owner: ctx.sessionManager.getSessionId(), id, items, leaf, path });
      writeFileSync(path, items.map(({ row }) => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
      return result({ path, messages: items.length, estimatedTokens: total(items), contextWindow: id ? undefined : ctx.getContextUsage()?.contextWindow });
    },
  });
  pi.registerTool({
    name: "context__update", label: "context.update", namespace, exposure: "codemode",
    description: "Validate and apply edited JSONL. Self edits take effect at turn end. Messages appended after get are preserved.",
    parameters: Type.Object({ path: Type.String() }),
    outputSchema: Type.Object({ removed: Type.Number(), modified: Type.Number(), tokensBefore: Type.Number(), tokensAfter: Type.Number(), tokensSaved: Type.Number(), status: Type.String() }),
    async execute(_, { path }, _signal, _update, ctx) {
      const snapshot = [...snapshots.values()].find(s => s.path === path && s.owner === ctx.sessionManager.getSessionId());
      if (!snapshot) throw new Error("Unknown or expired snapshot; use the original path from context.get");
      const { id, leaf } = snapshot;
      const { edits, removed, modified, saved } = plan(snapshot.items, readSnapshot(path));
      const prepare = (session: ExtensionContext["sessionManager"]): Summary => {
        if (leaf && !session.getBranch().some(e => e.id === leaf)) throw new Error("Branch changed; get a fresh snapshot");
        const tokensBefore = check(snapshot, session.buildSessionProjection().entries);
        return { id, removed, modified, tokensBefore, tokensAfter: tokensBefore - saved, snapshotLeaf: leaf };
      };
      const summary = id ? child(id, session => {
        const summary = prepare(session);
        for (const edit of edits) session.appendContextEdit(edit.targetId, edit.replacement);
        return summary;
      }) : prepare(ctx.sessionManager);
      if (id) pi.appendEntry(summaryType, summary);
      else pending = { snapshot, edits, summary };
      discard(snapshot);
      return result({ removed, modified, tokensBefore: summary.tokensBefore, tokensAfter: summary.tokensAfter, tokensSaved: saved, status: id ? "applied" : "queued" });
    },
  });
}
