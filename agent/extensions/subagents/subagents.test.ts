/**
 * Offline unit & RPC integration tests for the subagents v2 extension.
 *
 * Run with:
 *   node --test agent/extensions/subagents/subagents.test.ts
 */
import assert from "node:assert/strict";
import type { ActivityState as SubagentUiState } from "../lib/activity";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
await import(new URL("../lib/test-pi.ts", import.meta.url).href);

const { resolveChildCwd, verifySandboxPolicy } = await import("./paths");
const {
  buildModelList,
  readSubagentModels,
  resolveAndValidateModel,
  validateThinkingLevel,
} = await import("./config");
const {
  createInitialSessionFile,
  formatActivityWindow,
  parsePersistedSession,
  readActiveLock,
  releaseLock,
  writeLock,
} = await import("./history");
const { SubagentManager } = await import("./manager");
const { default: registerSubagentsExtension } = await import("./index");

function makeTmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `pi-subagents-test-${prefix}-`));
}

/**
 * Tiny fake Pi RPC child process written to a temp JS file.
 * Behavior is controlled via FAKE_RPC_MODE env var or prompt keywords:
 *   - "NO_SANDBOX": omits sandbox active status (tests fail-closed startup)
 *   - "UI_DIALOG": emits a blocking confirm dialog during startup and asserts cancellation
 *   - "DELAY:<ms>": delays completion before emitting agent_settled
 *   - "HOLD": stays running until aborted/stopped or killed
 *   - "BASH_WARN": emits direct bash tool_execution_start and holds until stopped
 *   - "NESTED_BASH_WARN": emits nested bash tool_execution_start (with parentToolCallId)
 *   - "CRASH": exits with code 1 right after accepting prompt
 *   - "HANDLED": responds to prompt with disposition: "handled"
 *   - default: completes immediately with "Echo: <prompt>" and emits usage
 */
function writeFakeRpcScript(dir: string): string {
  const scriptPath = join(dir, "fake-rpc.mjs");
  const source = `
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const sessionIdx = args.indexOf("--session");
const sessionFile = sessionIdx >= 0 ? args[sessionIdx + 1] : null;
const mode = process.env.FAKE_RPC_MODE || "";

const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const appendEntry = (entry) => {
  if (!sessionFile) return;
  appendFileSync(sessionFile, JSON.stringify(entry) + "\\n", "utf8");
};

let uiCancelled = false;
let clearedQueue = false;
let aborted = false;
let activeTimer = null;

// Startup: emit sandbox status unless NO_SANDBOX
if (mode !== "NO_SANDBOX") {
  out({
    type: "extension_ui_request",
    id: "sb-status-1",
    method: "setStatus",
    statusKey: "subagent-sandbox",
    statusText: "active",
  });
}

if (mode === "UI_DIALOG") {
  out({
    type: "extension_ui_request",
    id: "dlg-1",
    method: "confirm",
    title: "Trust project?",
    message: "Should we trust this directory?",
  });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).replace(/\\r$/, "");
    buf = buf.slice(nl + 1);
    if (line) handleLine(line);
    nl = buf.indexOf("\\n");
  }
});

process.stdin.on("end", () => {
  if (activeTimer) clearTimeout(activeTimer);
  process.exit(0);
});

function handleLine(line) {
  const msg = JSON.parse(line);
  if (msg.type === "extension_ui_response") {
    if (msg.id === "dlg-1" && msg.cancelled === true) {
      uiCancelled = true;
    }
    return;
  }

  if (msg.type === "get_state") {
    out({
      id: msg.id,
      type: "response",
      command: "get_state",
      success: true,
      data: {
        model: { provider: "test-provider", id: "fast-model" },
        thinkingLevel: "medium",
        isStreaming: false,
        isCompacting: false,
        steeringMode: "one-at-a-time",
        followUpMode: "one-at-a-time",
        sessionFile: sessionFile || "",
        sessionId: "fake",
        autoCompactionEnabled: true,
        messageCount: 0,
        pendingMessageCount: 0,
      },
    });
    return;
  }

  if (msg.type === "steer") {
    out({
      id: msg.id,
      type: "response",
      command: "steer",
      success: true,
      data: { disposition: "queued" },
    });
    return;
  }

  if (msg.type === "clear_queue") {
    clearedQueue = true;
    out({
      id: msg.id,
      type: "response",
      command: "clear_queue",
      success: true,
      data: { steering: [], followUp: [] },
    });
    return;
  }

  if (msg.type === "abort") {
    aborted = true;
    if (activeTimer) clearTimeout(activeTimer);
    out({ id: msg.id, type: "response", command: "abort", success: true });
    out({ type: "agent_settled", aborted: true });
    return;
  }

  if (msg.type === "prompt") {
    const text = msg.message || "";
    if (text === "HANDLED") {
      out({
        id: msg.id,
        type: "response",
        command: "prompt",
        success: true,
        data: { disposition: "handled" },
      });
      return;
    }

    out({
      id: msg.id,
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });

    appendEntry({
      type: "message",
      id: "u-" + Math.random().toString(16).slice(2, 8),
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: text, timestamp: Date.now() },
    });

    if (text === "CRASH") {
      process.stderr.write("fatal child crash\\n");
      process.exit(1);
    }

    if (text === "HOLD") {
      out({ type: "tool_execution_start", toolCallId: "tc-hold", toolName: "read", args: { path: "a.ts" } });
      return;
    }

    if (text === "BASH_WARN") {
      out({ type: "tool_execution_start", toolCallId: "tc-bash-1", toolName: "bash", args: { command: "sleep 999" } });
      return;
    }

    if (text === "NESTED_BASH_WARN") {
      out({ type: "tool_execution_start", toolCallId: "tc-cm", toolName: "codemode", args: { code: "..." } });
      out({
        type: "tool_execution_start",
        toolCallId: "tc-cm/1",
        parentToolCallId: "tc-cm",
        toolName: "bash",
        args: { command: "sleep 999" },
      });
      return;
    }

    const delayMatch = text.match(/^DELAY:(\\d+)/);
    const delayMs = delayMatch ? Number(delayMatch[1]) : 10;

    activeTimer = setTimeout(() => {
      if (aborted) return;
      const reply = text === "CHECK_UI"
        ? "uiCancelled=" + uiCancelled
        : text === "CHECK_ENV"
          ? "depth=" + process.env.PI_SUBAGENT_DEPTH + ",req=" + process.env.PI_SUBAGENT_REQUIRE_SANDBOX + ",cwd=" + process.cwd()
          : "Echo: " + text;
      const assistantMsg = {
        role: "assistant",
        content: [{ type: "text", text: reply }],
        api: "openai-responses",
        provider: "test-provider",
        model: "fast-model",
        usage: {
          input: 100,
          output: 25,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 125,
          cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      appendEntry({
        type: "message",
        id: "a-" + Math.random().toString(16).slice(2, 8),
        parentId: null,
        timestamp: new Date().toISOString(),
        message: assistantMsg,
      });
      out({ type: "message_end", message: assistantMsg });
      out({ type: "agent_settled", aborted: false });
    }, delayMs);
  }
}
`;
  writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

const TEST_MODELS = [
  {
    id: "fast-model",
    name: "Fast Model",
    api: "openai-responses",
    provider: "test-provider",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  },
  {
    id: "smart-model",
    name: "Smart Model",
    api: "openai-responses",
    provider: "test-provider",
    baseUrl: "https://example.invalid",
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh" },
    input: ["text"],
    cost: { input: 5, output: 10, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
  },
  {
    id: "plain-model",
    name: "Plain Model",
    api: "openai-responses",
    provider: "other-provider",
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0.5, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64000,
    maxTokens: 4096,
  },
] as any[];

describe("paths and sandbox policy", () => {
  it("allows parent cwd and descendant directories, rejects escapes and symlinks", () => {
    const root = makeTmpDir("paths");
    try {
      const parent = join(root, "repo");
      const child = join(parent, "worktrees", "backend");
      const sibling = join(root, "sibling");
      const file = join(parent, "file.txt");
      const escapeLink = join(parent, "escape-link");
      mkdirSync(child, { recursive: true });
      mkdirSync(sibling, { recursive: true });
      writeFileSync(file, "hi", "utf8");
      symlinkSync(sibling, escapeLink);

      assert.equal(resolveChildCwd(parent), resolveChildCwd(parent, "."));
      assert.equal(resolveChildCwd(parent, "worktrees/backend"), resolveChildCwd(parent, child));

      assert.throws(() => resolveChildCwd(parent, "../sibling"), /outside the parent/);
      assert.throws(() => resolveChildCwd(parent, sibling), /outside the parent/);
      assert.throws(() => resolveChildCwd(parent, "escape-link"), /outside the parent/);
      assert.throws(() => resolveChildCwd(parent, "does-not-exist"), /does not exist/);
      assert.throws(() => resolveChildCwd(parent, "file.txt"), /not a directory/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifies sandbox policy and fails closed when disabled, prompt mode, or unsupported", () => {
    const root = makeTmpDir("sb-policy");
    try {
      const agentDir = join(root, "agent");
      const projectDir = join(root, "project");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(join(projectDir, ".pi"), { recursive: true });

      writeFileSync(join(agentDir, "sandbox.json"), JSON.stringify({ enabled: true, mode: "sandbox" }));
      assert.doesNotThrow(() => verifySandboxPolicy(projectDir, agentDir, "darwin"));
      assert.throws(() => verifySandboxPolicy(projectDir, agentDir, "win32"), /not supported/);

      writeFileSync(join(projectDir, ".pi", "sandbox.json"), JSON.stringify({ enabled: false }));
      assert.throws(() => verifySandboxPolicy(projectDir, agentDir, "darwin"), /disabled/);

      writeFileSync(join(projectDir, ".pi", "sandbox.json"), JSON.stringify({ enabled: true, mode: "prompt" }));
      assert.throws(() => verifySandboxPolicy(projectDir, agentDir, "darwin"), /mode is 'prompt'/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("config and model validation", () => {
  it("reads subagentModels and validates models and thinking levels", () => {
    const root = makeTmpDir("cfg");
    try {
      assert.equal(readSubagentModels(root).status, "absent");

      writeFileSync(join(root, "settings.json"), JSON.stringify({ subagentModels: [] }));
      assert.equal(readSubagentModels(root).status, "invalid");

      writeFileSync(
        join(root, "settings.json"),
        JSON.stringify({
          subagentModels: {
            "test-provider/fast-model": "default fast",
          },
        }),
      );
      const cfg = readSubagentModels(root);
      assert.equal(cfg.status, "ok");
      assert.equal(cfg.models[0].id, "test-provider/fast-model");

      // Non-curated available model is accepted
      const plain = resolveAndValidateModel("other-provider/plain-model", TEST_MODELS);
      assert.equal(plain.id, "plain-model");

      // Unknown model rejected
      assert.throws(() => resolveAndValidateModel("test-provider/missing", TEST_MODELS), /not available/);

      // Thinking validation
      const fast = resolveAndValidateModel("test-provider/fast-model", TEST_MODELS);
      const smart = resolveAndValidateModel("test-provider/smart-model", TEST_MODELS);
      assert.equal(validateThinkingLevel("high", fast), "high");
      assert.throws(() => validateThinkingLevel("xhigh", fast), /not supported/);
      assert.equal(validateThinkingLevel("xhigh", smart), "xhigh");
      assert.throws(() => validateThinkingLevel("medium", plain), /not supported/);

      // Model listing
      const curated = buildModelList(cfg.models, TEST_MODELS, false);
      assert.equal(curated.defaultModel, "test-provider/fast-model");
      assert.equal(curated.models.length, 1);
      assert.deepEqual(curated.models[0].thinkingLevels, ["off", "minimal", "low", "medium", "high"]);

      const all = buildModelList(cfg.models, TEST_MODELS, true);
      assert.equal(all.models.length, 3);
      assert.equal(all.models.find((m) => m.id === "other-provider/plain-model")?.recommended, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("history, truncation, nested calls, and crash recovery", () => {
  it("formats activity windows with limit and recursive truncation", () => {
    const longStr = "x".repeat(200);
    const activities = [
      { message: "first" },
      { tool: "bash", args: { command: longStr, nested: [longStr, 42] }, status: "completed" as const, output: longStr },
      { message: longStr },
    ];

    assert.deepEqual(formatActivityWindow(activities, 0, true), []);

    const win = formatActivityWindow(activities, 2, true);
    assert.equal(win.length, 2);
    assert.ok("tool" in win[0]);
    if ("tool" in win[0]) {
      assert.equal((win[0].args.command as string).length, 120);
      assert.ok((win[0].args.command as string).endsWith("…"));
      assert.equal(((win[0].args.nested as unknown[])[0] as string).length, 120);
      assert.equal((win[0].args.nested as unknown[])[1], 42);
      assert.equal(win[0].output?.length, 120);
    }
    assert.ok("message" in win[1]);
    if ("message" in win[1]) {
      assert.equal(win[1].message.length, 120);
    }

    const raw = formatActivityWindow(activities, 2, false);
    assert.ok("message" in raw[1] && raw[1].message.length === 200);
  });

  it("parses nestedCalls, ignores thinking, and marks unconfirmed runs as interrupted", () => {
    const root = makeTmpDir("history");
    try {
      const bucket = join(root, "subagent-sessions", "parent-1");
      const file = createInitialSessionFile(bucket, "sub-aabbccdd", root);
      const header = JSON.parse(readFileSync(file, "utf8"));
      assert.ok(!("parentSession" in header) && !("branchedFrom" in header));

      // Simulate a run where parent crashed while tool was in flight after one completed codemode call
      const entries = [
        {
          type: "custom",
          id: "c1",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          customType: "subagent-run",
          data: { runId: "r1", state: "running", startedAt: 1000, prompt: "Investigate\n   the   bug" },
        },
        {
          type: "message",
          id: "m1",
          parentId: "c1",
          timestamp: "2026-01-01T00:00:01.000Z",
          message: { role: "user", content: "Investigate\n   the   bug", timestamp: 1001 },
        },
        {
          type: "message",
          id: "m2",
          parentId: "m1",
          timestamp: "2026-01-01T00:00:02.000Z",
          message: {
            role: "assistant",
            provider: "test-provider",
            model: "fast-model",
            stopReason: "toolUse",
            timestamp: 1002,
            content: [
              { type: "thinking", thinking: "secret private reasoning" },
              { type: "text", text: "Checking files." },
              { type: "toolCall", id: "call-1", name: "codemode", arguments: { code: "await tools.bash({command:'ls'})" } },
            ],
          },
        },
        {
          type: "message",
          id: "m3",
          parentId: "m2",
          timestamp: "2026-01-01T00:00:03.000Z",
          message: {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "codemode",
            isError: false,
            durationMs: 50,
            timestamp: 1003,
            content: [{ type: "text", text: "ok" }],
            nestedCalls: {
              complete: true,
              calls: [
                { id: "call-1/1", name: "bash", arguments: { command: "ls" }, status: "ok", durationMs: 20 },
              ],
            },
          },
        },
      ];
      writeFileSync(
        file,
        readFileSync(file, "utf8") + entries.map((e) => JSON.stringify(e)).join("\n") + "\n",
        "utf8",
      );

      const snap = parsePersistedSession(file, null);
      assert.ok(snap);
      assert.equal(snap.status, "interrupted");
      assert.deepEqual(snap.lastResult, { id: "sub-aabbccdd", status: "interrupted" });
      assert.equal(snap.prompt, "Investigate\n   the   bug");
      // Thinking block must not appear; text + codemode + nested bash = 3 activities
      assert.equal(snap.activity.length, 3);
      assert.deepEqual(snap.activity[0], { message: "Checking files." });
      assert.ok("tool" in snap.activity[1] && snap.activity[1].tool === "codemode");
      assert.ok("tool" in snap.activity[2] && snap.activity[2].tool === "bash" && snap.activity[2].durationMs === 20);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("SubagentManager end-to-end offline RPC lifecycle", () => {
  function setupManager(opts: { bashWarningMs?: number; extraEnvMode?: string } = {}) {
    const root = makeTmpDir("mgr");
    const agentDir = join(root, "agent");
    const parentCwd = join(root, "repo");
    const childSubdir = join(parentCwd, "sub");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(childSubdir, { recursive: true });
    const fakeScript = writeFakeRpcScript(root);

    const notifications: Array<{ customType: string; content: string; details?: unknown }> = [];
    const usages: Array<{ kind: string; provider: string; model: string; usage: any; note?: string }> = [];
    const uiUpdates: SubagentUiState[] = [];

    if (opts.extraEnvMode) process.env.FAKE_RPC_MODE = opts.extraEnvMode;
    else delete process.env.FAKE_RPC_MODE;

    const links: string[][] = [];
    const manager = new SubagentManager(
      {
        getAgentDir: () => agentDir,
        getParentSessionId: () => "parent-session-1",
        linkSubagent: async (child, parent) => {
          links.push([child, parent]);
          throw new Error("spawn agentsview ENOENT");
        },
        getParentCwd: () => parentCwd,
        getParentModel: () => TEST_MODELS[0],
        getAvailableModels: () => TEST_MODELS,
        sendMessage: (message) => {
          notifications.push(message);
        },
        appendUsage: (record) => {
          usages.push(record);
        },
        onUiChange: (state) => {
          uiUpdates.push(state);
        },
      },
      {
        executable: process.execPath,
        baseArgs: [fakeScript],
        bashWarningMs: opts.bashWarningMs ?? 500,
        startupTimeoutMs: 5_000,
        shutdownGraceMs: 1_000,
        recommendedModels: [{ id: "test-provider/fast-model", description: "default" }],
      },
    );

    return { root, agentDir, parentCwd, childSubdir, manager, notifications, usages, uiUpdates, links };
  }

  it("supports start, wait, repeated wait, resume, usage accounting, and UI state", async () => {
    const env = setupManager();
    try {
      const { id } = await env.manager.start({ prompt: "hello world", cwd: "sub" });
      assert.match(id, /^sub-/);

      const res = await env.manager.wait({ id });
      assert.deepEqual(res, { id, status: "completed", result: "Echo: hello world" });

      // Active waiter received result -> no duplicate background push
      assert.equal(env.notifications.length, 0);

      // Repeated read does not consume result
      const res2 = await env.manager.wait({ id });
      assert.deepEqual(res2, res);

      // Usage attributed once
      assert.equal(env.usages.length, 1);
      assert.equal(env.usages[0].usage.totalTokens, 125);

      assert.deepEqual(env.uiUpdates.at(-1), {
        counts: { running: 0, completed: 1, failed: 0, cancelled: 0 },
        active: [],
      });

      // Inspect shows persisted session & AgentsView ID
      const info = env.manager.inspect({ id });
      assert.equal(info.status, "completed");
      assert.equal(info.agentsViewId, `pi:${id}`);
      assert.ok(existsSync(info.sessionFile));

      // Resume same session: denominator stays 1, usage attributed only for the new turn
      await env.manager.resume({ id, prompt: "CHECK_ENV" });
      const res3 = await env.manager.wait({ id });
      assert.equal(res3.status, "completed");
      if (res3.status === "completed") {
        assert.ok(res3.result.includes("depth=1"));
        assert.ok(res3.result.includes("req=1"));
      }
      assert.deepEqual(env.links, [[`pi:${id}`, "pi:parent-session-1"]]);
      assert.equal(env.usages.length, 2);
      assert.equal(env.usages[1].usage.totalTokens, 125);
      assert.deepEqual(env.uiUpdates.at(-1), {
        counts: { running: 0, completed: 1, failed: 0, cancelled: 0 },
        active: [],
      });
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  it("provides synchronous exclusive access only to inactive sessions owned by this parent", async () => {
    const env = setupManager();
    try {
      const { id } = await env.manager.start({ prompt: "finished" });
      await env.manager.wait({ id });
      const bucket = join(env.agentDir, "subagent-sessions", "parent-session-1");

      const result = env.manager.withInactiveSession(id, (file) => {
        assert.ok(existsSync(file));
        assert.deepEqual(readActiveLock(bucket, id)?.pid, process.pid);
        return file;
      });
      assert.equal(typeof result, "string");
      assert.equal(readActiveLock(bucket, id), null);

      writeLock(bucket, id, { pid: process.pid, runId: "other-runtime", startedAt: Date.now() });
      assert.throws(
        () => env.manager.withInactiveSession(id, () => undefined),
        /still has an active process/,
      );
      releaseLock(bucket, id, "other-runtime");

      assert.throws(
        () => env.manager.withInactiveSession(id, () => { throw new Error("callback failed"); }),
        /callback failed/,
      );
      assert.equal(readActiveLock(bucket, id), null);

      createInitialSessionFile(
        join(env.agentDir, "subagent-sessions", "another-parent"),
        "sub-owned-outside",
        env.parentCwd,
      );
      assert.throws(
        () => env.manager.withInactiveSession("sub-owned-outside", () => undefined),
        /not found in this parent session/,
      );

      const running = await env.manager.start({ prompt: "HOLD" });
      assert.throws(
        () => env.manager.withInactiveSession(running.id, () => undefined),
        /already running/,
      );
      await env.manager.stop(running);
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  it("preserves the last result when a resume prompt does not start a run", async () => {
    const env = setupManager();
    try {
      const agent = await env.manager.start({ prompt: "first" });
      const original = await env.manager.wait(agent);
      assert.equal(original.status, "completed");

      await assert.rejects(env.manager.resume({ ...agent, prompt: "HANDLED" }), /disposition='handled'/);
      assert.deepEqual(await env.manager.wait(agent), original);
      assert.equal(env.manager.inspect(agent).status, "completed");
      assert.deepEqual(env.uiUpdates.at(-1)?.counts, { running: 0, completed: 1, failed: 0, cancelled: 0 });
      assert.equal(env.manager.list().agents[0].status, "completed");

      await env.manager.resume({ ...agent, prompt: "second" });
      assert.deepEqual(await env.manager.wait(agent), { ...agent, status: "completed", result: "Echo: second" });
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  it("pushes background notification when nobody waits, and restores notification if wait is cancelled", async () => {
    const env = setupManager();
    try {
      const { id } = await env.manager.start({ prompt: "DELAY:120" });
      const ac = new AbortController();
      const waitPromise = env.manager.wait({ id }, ac.signal);
      ac.abort();
      await assert.rejects(waitPromise, /cancelled by caller/);

      // Child is still running; wait for background notification to arrive
      const deadline = Date.now() + 3000;
      while (env.notifications.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(env.notifications.length, 1);
      assert.equal(env.notifications[0].customType, "subagent-result");
      assert.ok(env.notifications[0].content.includes(`<subagent-result id="${id}" status="completed">`));
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  it("cancels blocking UI dialogs during startup and fails closed when sandbox status is absent", async () => {
    const envUi = setupManager({ extraEnvMode: "UI_DIALOG" });
    try {
      const { id } = await envUi.manager.start({ prompt: "CHECK_UI" });
      const res = await envUi.manager.wait({ id });
      assert.deepEqual(res, { id, status: "completed", result: "uiCancelled=true" });
    } finally {
      await envUi.manager.shutdown();
      rmSync(envUi.root, { recursive: true, force: true });
    }

    const envNoSb = setupManager({ extraEnvMode: "NO_SANDBOX" });
    try {
      await assert.rejects(
        envNoSb.manager.start({ prompt: "hello" }),
        /active OS sandbox/i,
      );
      assert.equal(envNoSb.manager.list().agents.length, 0);
    } finally {
      delete process.env.FAKE_RPC_MODE;
      await envNoSb.manager.shutdown();
      rmSync(envNoSb.root, { recursive: true, force: true });
    }
  });

  it("counts interrupted history as failed in the startup UI snapshot", async () => {
    const env = setupManager();
    try {
      createInitialSessionFile(
        join(env.agentDir, "subagent-sessions", "parent-session-1"),
        "sub-interrupted",
        env.parentCwd,
      );
      env.manager.updateFooter();
      assert.deepEqual(env.uiUpdates.at(-1), {
        counts: { running: 0, completed: 0, failed: 1, cancelled: 0 },
        active: [],
      });
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  it("publishes model id and thinking level from child RPC state for launch and resume", async () => {
    const env = setupManager();
    try {
      const { id } = await env.manager.start({ prompt: "HOLD" });
      const launched = env.uiUpdates.at(-1)?.active.find((agent) => agent.id === id);
      assert.equal(launched?.model, "fast-model");
      assert.equal(launched?.thinkingLevel, "medium");

      await env.manager.stop({ id });
      await env.manager.resume({ id, prompt: "HOLD" });
      const resumed = env.uiUpdates.at(-1)?.active.find((agent) => agent.id === id);
      assert.equal(resumed?.model, "fast-model");
      assert.equal(resumed?.thinkingLevel, "medium");
      await env.manager.stop({ id });
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  it("publishes labelled active agents and tool changes, preserving labels on in-memory resume", async () => {
    const env = setupManager();
    try {
      const { id } = await env.manager.start({ prompt: "HOLD", uiLabel: "Custom task" });
      const deadline = Date.now() + 2000;
      let active: SubagentUiState["active"][number] | undefined;
      while (Date.now() < deadline) {
        active = env.uiUpdates.at(-1)?.active.find(agent => agent.id === id);
        if (active?.currentTool) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(active?.uiLabel, "Custom task");
      assert.equal(active?.currentTool, "read");
      assert.equal(typeof active?.currentToolStartedAt, "number");

      await env.manager.stop({ id });
      assert.equal(env.uiUpdates.at(-1)?.counts.cancelled, 1);

      await env.manager.resume({ id, prompt: "HOLD" });
      const resumed = env.uiUpdates.at(-1)?.active.find(agent => agent.id === id);
      assert.equal(resumed?.uiLabel, "Custom task");
      await env.manager.stop({ id });
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  it("enforces concurrency limit of 8, supports steer and explicit stop without extra notification", async () => {
    const env = setupManager();
    try {
      const started: string[] = [];
      const launches = await Promise.all(
        Array.from({ length: 8 }, () => env.manager.start({ prompt: "HOLD" })),
      );
      for (const l of launches) started.push(l.id);

      // 9th must reject immediately
      await assert.rejects(
        env.manager.start({ prompt: "HOLD" }),
        /concurrency limit of 8.*Existing agents are unaffected/i,
      );

      // Steer works on running child
      const steerRes = await env.manager.steer({ id: started[0], message: "focus on tests" });
      assert.deepEqual(steerRes, { id: started[0], accepted: true, disposition: "queued" });

      // Stop resolves waiter as cancelled and sends NO notification
      const waiter = env.manager.wait({ id: started[0] });
      const stopRes = await env.manager.stop({ id: started[0] });
      assert.deepEqual(stopRes, { id: started[0], stopped: true });
      assert.deepEqual(await waiter, { id: started[0], status: "cancelled" });
      assert.equal(env.notifications.length, 0);

      // Slot freed -> can launch another
      const ninth = await env.manager.start({ prompt: "after stop" });
      const ninthRes = await env.manager.wait({ id: ninth.id });
      assert.equal(ninthRes.status, "completed");

      // Clean up remaining 7
      await Promise.all(started.slice(1).map((id) => env.manager.stop({ id })));
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  it("notifies on child crash, handles handled prompt disposition, and blocks resume on live orphan lock", async () => {
    const env = setupManager();
    try {
      const prompt = "First line\n" + "detail ".repeat(30) + "end";
      const long = await env.manager.start({ prompt });
      await env.manager.wait(long);
      assert.equal(env.manager.inspect(long).prompt.length, 120);
      assert.equal(env.manager.inspect({ ...long, truncate: false }).prompt, prompt);

      // Handled prompt disposition rejects launch
      await assert.rejects(env.manager.start({ prompt: "HANDLED" }), /disposition='handled'/);

      // Child crash sends one failure notification
      const { id } = await env.manager.start({ prompt: "CRASH" });
      const deadline = Date.now() + 3000;
      while (env.notifications.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(env.notifications.length, 1);
      assert.ok(env.notifications[0].content.includes(`status="failed"`));

      // Simulate an orphan lock with our own live PID -> resume must refuse
      const bucket = join(env.agentDir, "subagent-sessions", "parent-session-1");
      writeLock(bucket, id, { pid: process.pid, runId: "orphan-run", startedAt: Date.now() });
      assert.throws(() => writeLock(bucket, id, { pid: process.pid, runId: "other", startedAt: Date.now() }), /EEXIST/);
      await assert.rejects(
        env.manager.resume({ id, prompt: "try resume" }),
        /still has an active process/,
      );
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  it("reaps cancelled launches and frees their slots", async () => {
    const env = setupManager();
    try {
      const controller = new AbortController();
      const launches = Array.from({ length: 8 }, () =>
        env.manager.start({ prompt: "HOLD" }, controller.signal));
      controller.abort();
      const results = await Promise.allSettled(launches);
      assert.ok(results.every(r => r.status === "rejected"));
      assert.equal(env.manager.list().agents.length, 0);
      assert.equal(env.notifications.length, 0);
      const next = await env.manager.start({ prompt: "new launch" });
      assert.equal((await env.manager.wait(next)).status, "completed");
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });

  it("emits one-shot bash warning for both direct and nested bash tool calls", async () => {
    const env = setupManager({ bashWarningMs: 80 });
    try {
      const a = await env.manager.start({ prompt: "BASH_WARN" });
      const b = await env.manager.start({ prompt: "NESTED_BASH_WARN" });

      const deadline = Date.now() + 2000;
      while (env.notifications.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(env.notifications.length, 2);
      assert.ok(env.notifications.every((n) => n.customType === "subagent-warning"));
      assert.ok(env.notifications.some((n) => n.content.includes(`id="${a.id}"`)));
      assert.ok(env.notifications.some((n) => n.content.includes(`id="${b.id}"`)));

      await env.manager.stop({ id: a.id });
      await env.manager.stop({ id: b.id });
    } finally {
      await env.manager.shutdown();
      rmSync(env.root, { recursive: true, force: true });
    }
  });
});

describe("extension registration and no-recursion guard", () => {
  it("registers delegation and inactive session access only in the parent", () => {
    const prevSub = process.env.PI_SUBAGENT;
    const prevDepth = process.env.PI_SUBAGENT_DEPTH;
    try {
      delete process.env.PI_SUBAGENT;
      delete process.env.PI_SUBAGENT_DEPTH;

      const parentTools: string[] = [];
      const parentEvents: string[] = [];
      registerSubagentsExtension({
        registerTool: (t: any) => {
          assert.equal(t.exposure, "codemode");
          assert.equal(t.namespace?.name, t.name.split("__")[0]);
          parentTools.push(t.name);
        },
        events: { on: (name: string) => parentEvents.push(name) },
        on: (ev: string) => {
          parentEvents.push(ev);
          return () => {};
        },
      } as any);

      assert.deepEqual(parentTools.sort(), [
        "agents__inspect",
        "agents__list",
        "agents__models",
        "agents__resume",
        "agents__start",
        "agents__steer",
        "agents__stop",
        "agents__wait",
      ]);
      assert.ok(parentEvents.includes("subagents:with-inactive-session"));
      assert.ok(parentEvents.includes("before_agent_start"));
      assert.ok(parentEvents.includes("session_shutdown"));

      // Children can manage context but cannot delegate.
      process.env.PI_SUBAGENT = "1";
      const childTools: string[] = [];
      const childEvents: string[] = [];
      registerSubagentsExtension({
        events: { on: (name: string) => childEvents.push(name) },
        registerTool: (t: any) => childTools.push(t.name),
        on: (ev: string) => {
          childEvents.push(ev);
          return () => {};
        },
      } as any);
      assert.deepEqual(childTools, []);
      assert.deepEqual(childEvents, []);
    } finally {
      if (prevSub === undefined) delete process.env.PI_SUBAGENT;
      else process.env.PI_SUBAGENT = prevSub;
      if (prevDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
      else process.env.PI_SUBAGENT_DEPTH = prevDepth;
    }
  });
});
