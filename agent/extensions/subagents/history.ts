import type {
  AssistantMessage,
  NestedToolCallRecord,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  SESSION_ID_RE,
  SUBAGENT_RUN_ENTRY_TYPE,
  TRUNCATE_MAX_CHARS,
  type Activity,
  type AgentResult,
  type AgentStatus,
  type SubagentRunLifecycleEntry,
} from "./types";

export function validateSessionId(id: string): string {
  const trimmed = id.trim();
  if (!SESSION_ID_RE.test(trimmed)) {
    throw new Error(`Invalid agent id '${id}'. Expected a 'sub-...' session id.`);
  }
  return trimmed;
}

export function parentBucketDir(agentDir: string, parentSessionId: string): string {
  return join(agentDir, "subagent-sessions", parentSessionId);
}

export function findParentSessionFile(bucketDir: string, id: string): string | null {
  validateSessionId(id);
  if (!existsSync(bucketDir)) return null;
  try {
    const suffix = `_${id}.jsonl`;
    const match = readdirSync(bucketDir)
      .filter((f) => f.endsWith(suffix))
      .sort()
      .pop();
    return match ? join(bucketDir, match) : null;
  } catch {
    return null;
  }
}

export function listParentSessionFiles(bucketDir: string): string[] {
  if (!existsSync(bucketDir)) return [];
  try {
    return readdirSync(bucketDir)
      .filter((f) => f.endsWith(".jsonl") && f.includes("_sub-"))
      .sort()
      .map((f) => join(bucketDir, f));
  } catch {
    return [];
  }
}

export function createInitialSessionFile(
  bucketDir: string,
  id: string,
  cwd: string,
  parentSessionFile: string | undefined,
  parentSessionId: string,
): string {
  validateSessionId(id);
  mkdirSync(bucketDir, { recursive: true });
  const timestamp = new Date().toISOString();
  const fileTimestamp = timestamp.replace(/[:.]/g, "-");
  const sessionFile = join(bucketDir, `${fileTimestamp}_${id}.jsonl`);
  const header: Record<string, unknown> = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id,
    timestamp,
    cwd,
  };
  if (parentSessionFile) header.parentSession = parentSessionFile;
  if (!parentSessionFile && parentSessionId) header.branchedFrom = parentSessionId;
  writeFileSync(sessionFile, JSON.stringify(header) + "\n", "utf8");
  return sessionFile;
}

export function appendLifecycleEntry(sessionFile: string, entry: SubagentRunLifecycleEntry): void {
  try {
    SessionManager.open(sessionFile).appendCustomEntry(SUBAGENT_RUN_ENTRY_TYPE, entry);
  } catch {
    // best-effort: never fail a completed run because of lifecycle metadata write
  }
}

// ---------------------------------------------------------------------------
// PID lockfiles (orphan / concurrent writer protection across parent restarts)
// ---------------------------------------------------------------------------

export interface SessionLock {
  pid: number;
  runId: string;
  startedAt: number;
}

function lockPath(bucketDir: string, id: string): string {
  return join(bucketDir, `.${id}.lock`);
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readActiveLock(bucketDir: string, id: string): SessionLock | null {
  const path = lockPath(bucketDir, id);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SessionLock>;
    if (typeof parsed.pid === "number" && isPidAlive(parsed.pid)) {
      return {
        pid: parsed.pid,
        runId: typeof parsed.runId === "string" ? parsed.runId : "",
        startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
      };
    }
    // Stale lock from a dead process — clean it up.
    try {
      unlinkSync(path);
    } catch {
      // ignore
    }
    return null;
  } catch {
    return null;
  }
}

export function writeLock(bucketDir: string, id: string, lock: SessionLock): void {
  mkdirSync(bucketDir, { recursive: true });
  writeFileSync(lockPath(bucketDir, id), JSON.stringify(lock) + "\n", { flag: "wx" });
}

export function releaseLock(bucketDir: string, id: string, runId?: string): void {
  const path = lockPath(bucketDir, id);
  if (!existsSync(path)) return;
  try {
    if (runId) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SessionLock>;
      if (parsed.runId && parsed.runId !== runId) return;
    }
    unlinkSync(path);
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Truncation helpers
// ---------------------------------------------------------------------------

export function truncateText(text: string, maxChars = TRUNCATE_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  return text.slice(0, maxChars - 1) + "…";
}

export function collapsePrompt(prompt: string, maxChars = TRUNCATE_MAX_CHARS): string {
  return truncateText(prompt.replace(/\s+/g, " ").trim(), maxChars);
}

export function truncateValue(value: unknown, maxChars = TRUNCATE_MAX_CHARS): unknown {
  if (typeof value === "string") return truncateText(value, maxChars);
  if (Array.isArray(value)) return value.map((item) => truncateValue(item, maxChars));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = truncateValue(v, maxChars);
    }
    return out;
  }
  return value;
}

export function formatActivityWindow(
  activities: readonly Activity[],
  limit = 10,
  truncate = true,
): Activity[] {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (safeLimit === 0) return [];
  const slice = activities.slice(-safeLimit);
  if (!truncate) return slice.map((a) => ({ ...a }));
  return slice.map((a) => {
    if ("message" in a) {
      return { message: truncateText(a.message) };
    }
    return {
      tool: a.tool,
      args: truncateValue(a.args) as Record<string, unknown>,
      status: a.status,
      ...(a.durationMs !== undefined ? { durationMs: a.durationMs } : {}),
      ...(a.output !== undefined ? { output: truncateText(a.output) } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// Session JSONL parsing
// ---------------------------------------------------------------------------

export interface PersistedSessionSnapshot {
  id: string;
  sessionFile: string;
  agentsViewId: string;
  cwd?: string;
  model?: string;
  thinkingLevel?: string;
  prompt: string;
  status: AgentStatus;
  turns: number;
  elapsedMs?: number;
  lastResult: AgentResult;
  activity: Activity[];
  currentTool?: string;
  currentToolDurationMs?: number;
}

function extractUserText(msg: UserMessage): string {
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

export function extractAssistantText(msg: AssistantMessage): string {
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

function extractToolResultText(msg: ToolResultMessage): string | undefined {
  if (!Array.isArray(msg.content)) return undefined;
  const parts = msg.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text);
  if (parts.length === 0) return undefined;
  return parts.join("\n");
}

function nestedRecordToActivity(rec: NestedToolCallRecord): Activity {
  const status: "completed" | "failed" | "cancelled" =
    rec.status === "ok" ? "completed" : rec.status === "error" ? "failed" : "cancelled";
  return {
    tool: rec.name,
    args: (rec.arguments as Record<string, unknown> | undefined) ?? {},
    status,
    ...(typeof rec.durationMs === "number" ? { durationMs: rec.durationMs } : {}),
    ...(typeof rec.error === "string" && rec.error.length > 0 ? { output: rec.error } : {}),
  };
}

export function parsePersistedSession(
  sessionFile: string,
  liveLock: SessionLock | null = null,
): PersistedSessionSnapshot | null {
  let raw: string;
  try {
    raw = readFileSync(sessionFile, "utf8");
  } catch {
    return null;
  }

  const lines = raw.split("\n");
  let id: string | undefined;
  let cwd: string | undefined;
  let model: string | undefined;
  let thinkingLevel: string | undefined;
  let firstPrompt = "";
  let turns = 0;

  let firstTs: number | undefined;
  let lastTs: number | undefined;

  let latestLifecycle: SubagentRunLifecycleEntry | undefined;
  let latestLifecycleLineIndex = -1;
  let beforeLaunch: SubagentRunLifecycleEntry | undefined;
  let beforeLaunchLineIndex = -1;

  let lastMessage: { role: string; msg: unknown; lineIndex: number } | undefined;
  let lastAssistant: { msg: AssistantMessage; lineIndex: number } | undefined;

  const activities: Activity[] = [];
  const pendingTools = new Map<string, Extract<Activity, { tool: string }>>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // Tolerate truncated trailing line after an abrupt crash.
      continue;
    }

    if (typeof entry.timestamp === "string") {
      const parsedTs = Date.parse(entry.timestamp);
      if (!Number.isNaN(parsedTs)) {
        if (firstTs === undefined) firstTs = parsedTs;
        lastTs = parsedTs;
      }
    }

    if (entry.type === "session") {
      if (typeof entry.id === "string") id = entry.id;
      if (typeof entry.cwd === "string") cwd = entry.cwd;
      continue;
    }

    if (entry.type === "model_change") {
      if (typeof entry.provider === "string" && typeof entry.modelId === "string") {
        model = `${entry.provider}/${entry.modelId}`;
      }
      continue;
    }

    if (entry.type === "thinking_level_change") {
      if (typeof entry.thinkingLevel === "string") {
        thinkingLevel = entry.thinkingLevel;
      }
      continue;
    }

    if (entry.type === "custom" && entry.customType === SUBAGENT_RUN_ENTRY_TYPE && entry.data) {
      const data = entry.data as SubagentRunLifecycleEntry;
      if (data.state === "launch_rejected") {
        // Keep the original line index: any newer messages still signal interrupted work.
        if (latestLifecycle?.state === "running" && latestLifecycle.runId === data.runId) {
          latestLifecycle = beforeLaunch;
          latestLifecycleLineIndex = beforeLaunchLineIndex;
        }
        continue;
      }
      if (data.state === "running") {
        beforeLaunch = latestLifecycle;
        beforeLaunchLineIndex = latestLifecycleLineIndex;
      }
      latestLifecycle = data;
      latestLifecycleLineIndex = i;
      if (!firstPrompt && typeof data.prompt === "string" && data.prompt.trim()) {
        firstPrompt = data.prompt;
      }
      continue;
    }

    if (entry.type === "message" && entry.message && typeof entry.message === "object") {
      const msg = entry.message as Record<string, unknown>;
      const role = typeof msg.role === "string" ? msg.role : "";
      lastMessage = { role, msg, lineIndex: i };

      if (role === "user") {
        const text = extractUserText(msg as unknown as UserMessage);
        if (!firstPrompt && text.trim()) firstPrompt = text;
      } else if (role === "assistant") {
        const assistant = msg as unknown as AssistantMessage;
        turns += 1;
        lastAssistant = { msg: assistant, lineIndex: i };
        if (assistant.provider && assistant.model) {
          model = `${assistant.provider}/${assistant.model}`;
        }
        if (assistant.thinkingLevel) {
          thinkingLevel = assistant.thinkingLevel;
        }
        if (Array.isArray(assistant.content)) {
          for (const block of assistant.content) {
            if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
              activities.push({ message: block.text.trim() });
            } else if (block.type === "toolCall") {
              const tc = block as ToolCall;
              const act: Extract<Activity, { tool: string }> = {
                tool: tc.name,
                args: (tc.arguments as Record<string, unknown>) ?? {},
                status: "running",
              };
              activities.push(act);
              pendingTools.set(tc.id, act);
            }
          }
        }
      } else if (role === "toolResult") {
        const tr = msg as unknown as ToolResultMessage;
        const existing = pendingTools.get(tr.toolCallId);
        const output = extractToolResultText(tr);
        if (existing) {
          existing.status = tr.isError ? "failed" : "completed";
          if (typeof tr.durationMs === "number") existing.durationMs = tr.durationMs;
          if (output !== undefined) existing.output = output;
          pendingTools.delete(tr.toolCallId);
        } else {
          activities.push({
            tool: tr.toolName,
            args: {},
            status: tr.isError ? "failed" : "completed",
            ...(typeof tr.durationMs === "number" ? { durationMs: tr.durationMs } : {}),
            ...(output !== undefined ? { output } : {}),
          });
        }
        if (tr.nestedCalls?.calls) {
          for (const nc of tr.nestedCalls.calls) {
            activities.push(nestedRecordToActivity(nc));
          }
        }
      }
    }
  }

  if (!id) {
    const base = basename(sessionFile, ".jsonl");
    const idx = base.indexOf("_sub-");
    if (idx >= 0) id = base.slice(idx + 1);
    else return null;
  }

  // If no live process owns this session, any unresolved tool calls cannot still be running.
  if (!liveLock) {
    for (const act of pendingTools.values()) {
      act.status = "cancelled";
    }
  }

  // Determine status and lastResult
  let status: AgentStatus;
  let lastResult: AgentResult;

  if (liveLock) {
    status = "running";
    lastResult = { id, status: "interrupted" };
  } else if (latestLifecycle) {
    const hasMessagesAfterLifecycle =
      lastMessage !== undefined && lastMessage.lineIndex > latestLifecycleLineIndex;

    if (latestLifecycle.state === "completed" && !hasMessagesAfterLifecycle) {
      status = "completed";
      const resultText =
        typeof latestLifecycle.result === "string"
          ? latestLifecycle.result
          : lastAssistant
            ? extractAssistantText(lastAssistant.msg)
            : "";
      lastResult = { id, status: "completed", result: resultText };
    } else if (latestLifecycle.state === "failed" && !hasMessagesAfterLifecycle) {
      status = "failed";
      lastResult = { id, status: "failed", error: latestLifecycle.error ?? "Subagent failed" };
    } else if (latestLifecycle.state === "cancelled" && !hasMessagesAfterLifecycle) {
      status = "cancelled";
      lastResult = { id, status: "cancelled" };
    } else if (latestLifecycle.state === "interrupted" && !hasMessagesAfterLifecycle) {
      status = "interrupted";
      lastResult = { id, status: "interrupted" };
    } else {
      // Lifecycle recorded "running" (or new messages appeared after a terminal entry)
      // without a confirming terminal lifecycle entry -> crash / abrupt parent death.
      if (
        lastAssistant &&
        lastAssistant.lineIndex > latestLifecycleLineIndex &&
        lastAssistant.msg.stopReason === "error"
      ) {
        status = "failed";
        lastResult = {
          id,
          status: "failed",
          error: lastAssistant.msg.errorMessage || "Model request failed",
        };
      } else {
        status = "interrupted";
        lastResult = { id, status: "interrupted" };
      }
    }
  } else {
    // Legacy v1 session (no subagent-run entries)
    if (
      lastMessage?.role === "assistant" &&
      lastAssistant &&
      (lastAssistant.msg.stopReason === "stop" || lastAssistant.msg.stopReason === "length") &&
      pendingTools.size === 0
    ) {
      status = "completed";
      lastResult = { id, status: "completed", result: extractAssistantText(lastAssistant.msg) };
    } else if (lastAssistant && lastAssistant.msg.stopReason === "error") {
      status = "failed";
      lastResult = {
        id,
        status: "failed",
        error: lastAssistant.msg.errorMessage || "Model request failed",
      };
    } else if (lastAssistant && lastAssistant.msg.stopReason === "aborted") {
      status = "cancelled";
      lastResult = { id, status: "cancelled" };
    } else {
      status = "interrupted";
      lastResult = { id, status: "interrupted" };
    }
  }

  let elapsedMs: number | undefined;
  if (liveLock && liveLock.startedAt > 0) {
    elapsedMs = Math.max(0, Date.now() - liveLock.startedAt);
  } else if (latestLifecycle?.startedAt && latestLifecycle.endedAt) {
    elapsedMs = Math.max(0, latestLifecycle.endedAt - latestLifecycle.startedAt);
  } else if (firstTs !== undefined && lastTs !== undefined && lastTs >= firstTs) {
    elapsedMs = lastTs - firstTs;
  }

  return {
    id,
    sessionFile,
    agentsViewId: `pi:${id}`,
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    prompt: firstPrompt,
    status,
    turns,
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    lastResult,
    activity: activities,
  };
}
