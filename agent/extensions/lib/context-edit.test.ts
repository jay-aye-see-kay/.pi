import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

await import(new URL("./test-pi.ts", import.meta.url).href);
const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { default: registerContextEdit } = await import("../context-edit");
const user = (content: string) => ({ role: "user" as const, timestamp: 0, content });

function setup(t: TestContext, childFile?: string) {
  const session = SessionManager.inMemory();
  const hooks: Record<string, Function> = {}, tools: Record<string, Function> = {};
  const ctx = { sessionManager: session, getContextUsage: () => ({ contextWindow: 1000000 }) };
  const summaries: unknown[] = [];
  registerContextEdit({
    on(name: string, fn: Function) { hooks[name] = fn; },
    registerTool(tool: any) { tools[tool.name] = async (params: object) => (await tool.execute("", params, null, null, ctx)).structuredContent; },
    registerCommand() {}, registerEntryRenderer() {},
    appendEntry(_: string, data: unknown) { summaries.push(data); },
    events: {
      emit(name: string, request: any) {
        assert.equal(name, "subagents:with-inactive-session");
        if (childFile) request.access = (_: string, fn: Function) => fn(childFile);
      },
    },
  } as any);
  t.after(() => hooks.session_shutdown());
  return {
    session, summaries, hooks,
    async get(id?: string) {
      const { path } = await tools.context__get({ id });
      const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
      return { path, rows, update: (edited = rows) => {
        writeFileSync(path, edited.map(row => JSON.stringify(row)).join("\n"));
        return tools.context__update({ path });
      } };
    },
    finish: () => hooks.turn_end({ entries: [], context: { contextEntries: session.buildSessionProjection().entries } }, ctx),
  };
}

test("self: active projection, deferred native edits, raw history and later messages preserved", async t => {
  const { session, get, finish } = setup(t);
  session.appendMessage(user("pre-compaction"));
  const first = session.appendMessage(user("kept"));
  session.appendCompaction("summary", first, 999);
  const prior = session.appendMessage(user("obsolete"));
  session.appendContextEdit(prior, { content: "revised" });
  const { rows, path, update } = await get();
  assert.deepEqual(rows.map(r => r.content), ["summary", "kept", "revised"]);
  session.appendMessage(user("later"));
  rows[1].content = "short";
  rows.pop();
  const queued = await update();
  assert.equal(queued.status, "queued");
  session.appendMessage(user("tail"));
  assert(!existsSync(path));
  const { entries } = finish();
  assert.equal(entries.at(-1).data.removed, 1);
  assert.equal(entries.at(-1).data.tokensBefore, queued.tokensBefore + 1);
  assert.equal(entries.at(-1).data.tokensAfter, queued.tokensAfter + 1);
  for (const draft of entries.slice(0, -1)) session.appendContextEdit(draft.targetId, draft.replacement);
  assert.deepEqual((await get()).rows.map(r => r.content), ["summary", "short", "later", "tail"]);
  assert.equal((session.getEntry(first) as any).message.content, "kept");
});

test("reject malformed history, partial tool exchanges and stale snapshots before committing", async t => {
  const { session, get, finish } = setup(t);
  const first = session.appendMessage(user("task"));
  session.appendMessage({ role: "assistant", content: [
    { type: "thinking", thinking: "private" },
    { type: "text", text: "reading", textSignature: "private-signature" },
    { type: "toolCall", id: "call", name: "read", arguments: {} },
  ] } as any);
  session.appendMessage({ role: "toolResult", toolCallId: "call", toolName: "read", timestamp: 0, isError: false, content: [{ type: "text", text: "long result" }] });
  const { rows, update } = await get();
  assert(!JSON.stringify(rows).includes("private"));
  await assert.rejects(update(rows.slice(0, 2)), /together/);
  await assert.rejects(update([...rows].reverse()), /reordered/);
  await assert.rejects(update([{ ...rows[0], role: "assistant" }, ...rows.slice(1)]), /Only edit/);
  await assert.rejects(update([rows[0], { ...rows[1], content: "fake" }, rows[2]]), /tool calls/);
  session.appendContextEdit(first, { content: "changed" });
  await assert.rejects(update([rows[0]]), /fresh snapshot/);
  assert.equal(finish(), undefined);
  const fresh = await get();
  fresh.rows[1].content.shift();
  fresh.rows[2].content = "short";
  assert.equal((await fresh.update()).modified, 2);
  const { entries } = finish();
  assert.equal(entries[0].replacement.content[0].textSignature, "private-signature");
  assert.deepEqual(entries[1].replacement.content, [{ type: "text", text: "short" }]);
});

test("inactive child: persisted edits visible on reopen and summary in parent", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-edit-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = SessionManager.create(dir, dir);
  child.appendMessage(user("old"));
  child.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }] } as any);
  const file = child.getSessionFile()!;
  const { get, summaries } = setup(t, file);
  const { rows, update } = await get("child");
  rows[0].content = "new";
  assert.equal((await update()).status, "applied");
  assert.equal(summaries.length, 1);
  assert.equal((SessionManager.open(file).buildSessionProjection().messages[0] as any).content, "new");
});

test("without subagents only child access is unavailable", async t => {
  const { get } = setup(t);
  await assert.rejects(get("child"), /requires the subagents extension/);
});

const usage = (tokens: number, contextWindow = 500_000) => ({
  tokens,
  contextWindow,
  percent: (tokens / contextWindow) * 100,
});

function fixture(t: TestContext) {
  const { hooks } = setup(t);
  let currentUsage: ReturnType<typeof usage> | undefined;
  const messages = [{ role: "user", content: "Continue", timestamp: 1 }];
  return {
    setUsage(next: ReturnType<typeof usage>) { currentUsage = next; },
    invoke() {
      const result = hooks.context({ messages }, { getContextUsage: () => currentUsage }) as
        | { messages: { role: string; content: string; timestamp: number }[] }
        | undefined;
      return result?.messages.at(-1)?.content ?? "";
    },
    messages,
  };
}

test("notifies once per token milestone and capacity crossing", t => {
  const awareness = fixture(t);
  awareness.setUsage(usage(310_000, 350_000));
  const reminder = awareness.invoke();
  assert.match(reminder, /310k \/ 350k tokens \(89%\)/);
  assert.doesNotMatch(reminder, /100k|200k/);
  assert.match(reminder, /Prioritise finishing/);
  assert.match(reminder, /Near capacity/);
  assert.match(reminder, /prompt cache/);

  awareness.setUsage(usage(340_000, 350_000));
  assert.equal(awareness.invoke(), "");
});

test("re-arms notifications after a substantial reduction", t => {
  const awareness = fixture(t);
  awareness.setUsage(usage(200_000));
  assert.match(awareness.invoke(), /200k/);
  awareness.setUsage(usage(250_000));
  assert.equal(awareness.invoke(), "");
  awareness.setUsage(usage(100_000));
  assert.equal(awareness.invoke(), "");
  awareness.setUsage(usage(201_000));
  assert.match(awareness.invoke(), /201k/);
  awareness.setUsage(usage(305_000));
  assert.match(awareness.invoke(), /replanning/);
});

test("gradual reductions re-arm only future crossings", t => {
  const awareness = fixture(t);
  awareness.setUsage(usage(350_000, 1_000_000));
  assert.match(awareness.invoke(), /350k/);
  for (const tokens of [280_000, 210_000, 140_000]) {
    awareness.setUsage(usage(tokens, 1_000_000));
    assert.equal(awareness.invoke(), "");
  }
  awareness.setUsage(usage(201_000, 1_000_000));
  assert.match(awareness.invoke(), /201k/);
  awareness.setUsage(usage(301_000, 1_000_000));
  assert.match(awareness.invoke(), /301k/);
});

test("adds reminders to the transient context without changing existing messages", t => {
  const awareness = fixture(t);
  awareness.setUsage(usage(100_000));
  const reminder = awareness.invoke();
  assert.match(reminder, /100k/);
  assert.equal(awareness.messages.length, 1);
  assert.equal(awareness.messages[0].content, "Continue");
});
