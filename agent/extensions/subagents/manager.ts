import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent, UsageRecord } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import {
  buildModelList,
  formatProviderModel,
  readSubagentModels,
  resolveAndValidateModel,
  validateThinkingLevel,
} from "./config";
import {
  appendLifecycleEntry,
  collapsePrompt,
  createInitialSessionFile,
  extractAssistantText,
  findParentSessionFile,
  formatActivityWindow,
  listParentSessionFiles,
  parentBucketDir,
  parsePersistedSession,
  readActiveLock,
  releaseLock,
  validateSessionId,
  writeLock,
} from "./history";
import { resolveChildCwd, verifySandboxPolicy } from "./paths";
import { RpcSubprocess, type RpcExitInfo } from "./rpc";
import type { ActivityState as SubagentUiState } from "../lib/activity";
import {
  BASH_WARNING_MS,
  MAX_CONCURRENT_AGENTS,
  SHUTDOWN_GRACE_MS,
  STARTUP_TIMEOUT_MS,
  type Activity,
  type AgentInspect,
  type AgentResult,
  type AgentSummary,
  type AgentStatus,
  type ModelListEntry,
  type RecommendedModel,
} from "./types";

export interface RuntimeHooks {
  getAgentDir(): string;
  getParentSessionId(): string;
  linkSubagent(child: string, parent: string): Promise<unknown>;
  getParentCwd(): string;
  getParentModel(): Model<Api> | undefined;
  getAvailableModels(): readonly Model<Api>[];
  sendMessage(
    message: { customType: string; content: string; display: false; details?: unknown },
    options: { triggerTurn: true; deliverAs: "steer" },
  ): void;
  appendUsage(record: UsageRecord): void;
  onUiChange?(state: SubagentUiState): void;
}

export interface ManagerTestOverrides {
  executable?: string;
  baseArgs?: string[];
  bashWarningMs?: number;
  startupTimeoutMs?: number;
  shutdownGraceMs?: number;
  recommendedModels?: RecommendedModel[];
}

interface ActiveToolCall {
  toolCallId: string;
  tool: string;
  args: Record<string, unknown>;
  startedAt: number;
  parentToolCallId?: string;
}

interface LiveRun {
  id: string;
  runId: string;
  sessionFile: string;
  bucketDir: string;
  cwd: string;
  model: string;
  activityModel?: string;
  thinkingLevel?: string;
  prompt: string;
  startedAt: number;
  rpc: RpcSubprocess;
  turns: number;
  activeTools: Map<string, ActiveToolCall>;
  bashTimers: Map<string, ReturnType<typeof setTimeout>>;
  lastAssistantMessage?: AssistantMessage;
  incurredUsage: Map<string, { provider: string; model: string; usage: Usage }>;
  waiters: number;
  explicitStop: boolean;
  accepted: boolean;
  settledResult?: AgentResult;
  finalized: boolean;
  completionPromise: Promise<AgentResult>;
  resolveCompletion: (result: AgentResult) => void;
}

function addUsage(target: Usage, delta: Usage): void {
  target.input += delta.input;
  target.output += delta.output;
  target.cacheRead += delta.cacheRead;
  target.cacheWrite += delta.cacheWrite;
  if (delta.cacheWrite1h !== undefined) {
    target.cacheWrite1h = (target.cacheWrite1h ?? 0) + delta.cacheWrite1h;
  }
  if (delta.reasoning !== undefined) {
    target.reasoning = (target.reasoning ?? 0) + delta.reasoning;
  }
  if (delta.imageOutput !== undefined) {
    target.imageOutput = (target.imageOutput ?? 0) + delta.imageOutput;
  }
  target.totalTokens += delta.totalTokens;
  target.cost.input += delta.cost.input;
  target.cost.output += delta.cost.output;
  target.cost.cacheRead += delta.cost.cacheRead;
  target.cost.cacheWrite += delta.cost.cacheWrite;
  target.cost.total += delta.cost.total;
}

function cloneUsage(u: Usage): Usage {
  return {
    ...u,
    cost: { ...u.cost },
  };
}

function formatResultNotification(result: AgentResult): string {
  if (result.status === "completed") {
    return `<subagent-result id="${result.id}" status="completed">\n${result.result}\n</subagent-result>`;
  }
  if (result.status === "failed") {
    return `<subagent-result id="${result.id}" status="failed">\n${result.error}\n</subagent-result>`;
  }
  return `<subagent-result id="${result.id}" status="${result.status}">\n</subagent-result>`;
}

function formatBashWarning(id: string): string {
  return (
    `<subagent-warning id="${id}">\n` +
    `A bash command has been running for 5 minutes. If this is expected, do nothing.\n` +
    `Otherwise, investigate with tools.agents.inspect().\n` +
    `</subagent-warning>`
  );
}

export class SubagentManager {
  private readonly hooks: RuntimeHooks;
  private readonly overrides: ManagerTestOverrides;

  private activeSlots = 0;
  private readonly startingAgents = new Map<string, { uiLabel: string; startedAt: number }>();
  private readonly liveRuns = new Map<string, LiveRun>();
  private readonly uiLabels = new Map<string, string>();
  private readonly historyStatuses = new Map<string, AgentStatus>();
  private historyCached = false;
  private readonly launching = new Set<RpcSubprocess>();
  private shuttingDown = false;

  constructor(hooks: RuntimeHooks, overrides: ManagerTestOverrides = {}) {
    this.hooks = hooks;
    this.overrides = overrides;
  }

  private get bucketDir(): string {
    return parentBucketDir(this.hooks.getAgentDir(), this.hooks.getParentSessionId());
  }

  private get bashWarningMs(): number {
    return this.overrides.bashWarningMs ?? BASH_WARNING_MS;
  }

  private get startupTimeoutMs(): number {
    return this.overrides.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
  }

  private get shutdownGraceMs(): number {
    return this.overrides.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
  }

  private getRecommendedModels(): RecommendedModel[] {
    if (this.overrides.recommendedModels) return this.overrides.recommendedModels;
    const cfg = readSubagentModels(this.hooks.getAgentDir());
    return cfg.status === "ok" ? cfg.models : [];
  }

  updateFooter(): void {
    if (this.shuttingDown || !this.hooks.onUiChange) return;
    if (!this.historyCached) {
      this.historyCached = true;
      for (const file of listParentSessionFiles(this.bucketDir)) {
        const snapshot = parsePersistedSession(file, null);
        if (snapshot) this.historyStatuses.set(snapshot.id, snapshot.status);
      }
    }

    const active = [
      ...[...this.startingAgents].map(([id, agent]) => ({
        id,
        uiLabel: agent.uiLabel,
        startedAt: agent.startedAt,
        starting: true,
      })),
      ...[...this.liveRuns.values()].map((run) => {
        const tool = this.currentToolInfo(run);
        return {
          id: run.id,
          uiLabel: this.uiLabels.get(run.id) ?? collapsePrompt(run.prompt),
          startedAt: run.startedAt,
          ...(run.activityModel ? { model: run.activityModel } : {}),
          ...(run.thinkingLevel ? { thinkingLevel: run.thinkingLevel } : {}),
          ...(tool ? { currentTool: tool.tool, currentToolStartedAt: tool.startedAt } : {}),
        };
      }),
    ].sort((a, b) => a.startedAt - b.startedAt);
    const counts = { running: active.length, completed: 0, failed: 0, cancelled: 0 };
    for (const [id, status] of this.historyStatuses) {
      if (this.startingAgents.has(id) || this.liveRuns.has(id)) continue;
      if (status === "completed") counts.completed++;
      else if (status === "failed" || status === "interrupted") counts.failed++;
      else if (status === "cancelled") counts.cancelled++;
    }
    this.hooks.onUiChange({ counts, active });
  }

  private reserveSlotSync(): void {
    if (this.shuttingDown) {
      throw new Error("Cannot launch agent while session is shutting down.");
    }
    if (this.activeSlots >= MAX_CONCURRENT_AGENTS) {
      throw new Error(
        `Cannot launch agent: concurrency limit of ${MAX_CONCURRENT_AGENTS} active child processes reached. ` +
          `Existing agents are unaffected. Use list() or wait() before launching more.`,
      );
    }
    this.activeSlots += 1;
  }

  private releaseSlot(): void {
    if (this.activeSlots > 0) this.activeSlots -= 1;
  }

  // -------------------------------------------------------------------------
  // Public API (8 functions)
  // -------------------------------------------------------------------------

  async start(
    params: { prompt: string; model?: string; thinking?: string; cwd?: string; uiLabel?: string },
    signal?: AbortSignal,
  ): Promise<{ id: string }> {
    const prompt = params.prompt?.trim();
    if (!prompt) throw new Error("prompt must be a non-empty string.");

    const parentCwd = this.hooks.getParentCwd();
    const childCwd = resolveChildCwd(parentCwd, params.cwd);
    verifySandboxPolicy(parentCwd, this.hooks.getAgentDir());

    const available = this.hooks.getAvailableModels();
    const recommended = this.getRecommendedModels();
    const parentModel = this.hooks.getParentModel();
    const defaultSpec = recommended[0]?.id ?? (parentModel ? formatProviderModel(parentModel) : undefined);
    const requestedModel = params.model?.trim() || defaultSpec;
    if (!requestedModel) {
      throw new Error("No model specified and no default recommended or parent model is configured.");
    }
    const resolvedModel = resolveAndValidateModel(requestedModel, available);
    const thinking = params.thinking ? validateThinkingLevel(params.thinking, resolvedModel) : undefined;

    // Reserve concurrency slot synchronously before any async launch work.
    this.reserveSlotSync();
    const id = `sub-${randomUUID().slice(0, 8)}`;
    const runId = randomUUID();
    const bucket = this.bucketDir;
    const startedAt = Date.now();
    const uiLabel = params.uiLabel?.trim() || collapsePrompt(prompt);
    this.uiLabels.set(id, uiLabel);
    this.startingAgents.set(id, { uiLabel, startedAt });
    this.updateFooter();

    let sessionFile: string | undefined;
    try {
      const parentId = this.hooks.getParentSessionId();
      sessionFile = createInitialSessionFile(bucket, id, childCwd);
      const args = [
        ...(this.overrides.baseArgs ?? []),
        "--mode",
        "rpc",
        "--session",
        sessionFile,
        "--provider",
        resolvedModel.provider,
        "--model",
        resolvedModel.id,
        ...(thinking ? ["--thinking", thinking] : []),
        "-n",
        `subagent/${id}`,
      ];

      await this.launchAndAccept({
        id,
        runId,
        sessionFile,
        bucketDir: bucket,
        cwd: childCwd,
        parentCwd,
        model: formatProviderModel(resolvedModel),
        prompt,
        startedAt,
        args,
        signal,
      });

      // AgentsView is optional. Never wait for it or fail an accepted launch.
      void this.hooks.linkSubagent(`pi:${id}`, `pi:${parentId}`).catch(() => {});
      return { id };
    } catch (err) {
      this.startingAgents.delete(id);
      this.uiLabels.delete(id);
      releaseLock(bucket, id, runId);
      if (sessionFile) {
        try {
          unlinkSync(sessionFile);
        } catch {
          // ignore cleanup failure
        }
      }
      this.releaseSlot();
      this.updateFooter();
      throw err;
    }
  }

  async resume(
    params: { id: string; prompt: string; model?: string; thinking?: string; uiLabel?: string },
    signal?: AbortSignal,
  ): Promise<{ id: string }> {
    const id = validateSessionId(params.id);
    const prompt = params.prompt?.trim();
    if (!prompt) throw new Error("prompt must be a non-empty string.");

    const bucket = this.bucketDir;
    const sessionFile = findParentSessionFile(bucket, id);
    if (!sessionFile) {
      throw new Error(
        `Agent '${id}' not found in this parent session. Only children owned by the current parent session can be resumed.`,
      );
    }

    // Prevent concurrent writers (both in-memory and orphan PID lockfile).
    if (this.liveRuns.has(id) || this.startingAgents.has(id)) {
      throw new Error(`Agent '${id}' is already running. Only one run may write to a session at a time.`);
    }
    const existingLock = readActiveLock(bucket, id);
    if (existingLock) {
      throw new Error(
        `Agent '${id}' still has an active process (pid ${existingLock.pid}). Wait for it to exit before resuming.`,
      );
    }

    const persisted = parsePersistedSession(sessionFile, null);
    if (!persisted) {
      throw new Error(`Agent '${id}' session file could not be read.`);
    }

    const parentCwd = this.hooks.getParentCwd();
    const childCwd = resolveChildCwd(parentCwd, persisted.cwd);
    verifySandboxPolicy(parentCwd, this.hooks.getAgentDir());

    const available = this.hooks.getAvailableModels();
    let explicitModel: Model<Api> | undefined;
    if (params.model?.trim()) {
      explicitModel = resolveAndValidateModel(params.model.trim(), available);
    }
    const effectiveModelSpec = explicitModel ? formatProviderModel(explicitModel) : persisted.model;
    let thinking: string | undefined;
    if (params.thinking) {
      const modelForThinking =
        explicitModel ??
        (effectiveModelSpec ? resolveAndValidateModel(effectiveModelSpec, available) : undefined);
      if (!modelForThinking) {
        throw new Error(
          `Cannot validate thinking level '${params.thinking}': agent '${id}' has no known model. Pass an explicit model.`,
        );
      }
      thinking = validateThinkingLevel(params.thinking, modelForThinking);
    }

    // Reserve concurrency slot & session exclusivity synchronously before async work.
    this.reserveSlotSync();
    const runId = randomUUID();
    const startedAt = Date.now();
    const previousLabel = this.uiLabels.get(id);
    const uiLabel = params.uiLabel?.trim() || previousLabel || collapsePrompt(prompt);
    this.uiLabels.set(id, uiLabel);
    this.startingAgents.set(id, { uiLabel, startedAt });
    this.updateFooter();

    try {
      const args = [
        ...(this.overrides.baseArgs ?? []),
        "--mode",
        "rpc",
        "--session",
        sessionFile,
        ...(explicitModel ? ["--provider", explicitModel.provider, "--model", explicitModel.id] : []),
        ...(thinking ? ["--thinking", thinking] : []),
      ];

      await this.launchAndAccept({
        id,
        runId,
        sessionFile,
        bucketDir: bucket,
        cwd: childCwd,
        parentCwd,
        model: effectiveModelSpec ?? "unknown",
        prompt,
        startedAt,
        args,
        signal,
      });

      return { id };
    } catch (err) {
      this.startingAgents.delete(id);
      if (previousLabel) this.uiLabels.set(id, previousLabel);
      else this.uiLabels.delete(id);
      releaseLock(bucket, id, runId);
      this.releaseSlot();
      this.updateFooter();
      throw err;
    }
  }

  withInactiveSession<T>(id: string, fn: (file: string) => T): T {
    const validatedId = validateSessionId(id);
    const bucket = this.bucketDir;
    const sessionFile = findParentSessionFile(bucket, validatedId);
    if (!sessionFile) {
      throw new Error(
        `Agent '${validatedId}' not found in this parent session. Only children owned by the current parent session can be accessed.`,
      );
    }

    // Keep this synchronous, exclusive access consistent with resume's single-writer checks.
    if (this.liveRuns.has(validatedId) || this.startingAgents.has(validatedId)) {
      throw new Error(`Agent '${validatedId}' is already running. Only one run may write to a session at a time.`);
    }
    const existingLock = readActiveLock(bucket, validatedId);
    if (existingLock) {
      throw new Error(
        `Agent '${validatedId}' still has an active process (pid ${existingLock.pid}). Wait for it to exit before accessing its session.`,
      );
    }

    const runId = randomUUID();
    writeLock(bucket, validatedId, { pid: process.pid, runId, startedAt: Date.now() });
    try {
      return fn(sessionFile);
    } finally {
      releaseLock(bucket, validatedId, runId);
    }
  }

  async wait(params: { id: string }, signal?: AbortSignal): Promise<AgentResult> {
    const id = validateSessionId(params.id);

    const live = this.liveRuns.get(id);
    if (live) {
      if (signal?.aborted) {
        throw new Error("wait() cancelled by caller.");
      }
      live.waiters += 1;
      try {
        return await raceAbort(live.completionPromise, signal);
      } finally {
        live.waiters = Math.max(0, live.waiters - 1);
      }
    }

    if (this.startingAgents.has(id)) throw new Error(`Agent ${id} is still starting.`);

    const bucket = this.bucketDir;
    const sessionFile = findParentSessionFile(bucket, id);
    if (!sessionFile) {
      throw new Error(`Agent '${id}' not found in this parent session.`);
    }
    const lock = readActiveLock(bucket, id);
    if (lock) throw new Error(`Agent '${id}' is still running in another runtime.`);
    const snapshot = parsePersistedSession(sessionFile);
    if (!snapshot) {
      throw new Error(`Agent '${id}' session file could not be read.`);
    }
    return snapshot.lastResult;
  }

  list(): { agents: AgentSummary[] } {
    const bucket = this.bucketDir;
    const byId = new Map<string, AgentSummary>();

    for (const file of listParentSessionFiles(bucket)) {
      const parsed = parsePersistedSession(file, null);
      if (!parsed) continue;
      const lock = this.liveRuns.has(parsed.id) ? null : readActiveLock(bucket, parsed.id);
      const effective = lock ? (parsePersistedSession(file, lock) ?? parsed) : parsed;
      byId.set(effective.id, {
        id: effective.id,
        prompt: collapsePrompt(effective.prompt),
        status: effective.status,
        ...(effective.model ? { model: effective.model } : {}),
        ...(effective.cwd ? { cwd: effective.cwd } : {}),
        ...(effective.elapsedMs !== undefined ? { elapsedMs: effective.elapsedMs } : {}),
        turns: effective.turns,
      });
    }

    for (const run of this.liveRuns.values()) {
      const current = this.currentToolInfo(run);
      const prev = byId.get(run.id);
      byId.set(run.id, {
        id: run.id,
        prompt: prev?.prompt || collapsePrompt(run.prompt),
        status: "running",
        model: run.model,
        cwd: run.cwd,
        elapsedMs: Math.max(0, Date.now() - run.startedAt),
        turns: Math.max(prev?.turns ?? 0, run.turns),
        ...(current ? { currentTool: current.tool, currentToolDurationMs: current.durationMs } : {}),
      });
    }

    for (const id of this.startingAgents.keys()) {
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          prompt: "",
          status: "starting",
          turns: 0,
        });
      }
    }

    return { agents: [...byId.values()] };
  }

  inspect(params: { id: string; limit?: number; truncate?: boolean }): AgentInspect {
    const id = validateSessionId(params.id);
    const limit = params.limit ?? 10;
    const truncate = params.truncate ?? true;

    const bucket = this.bucketDir;
    const live = this.liveRuns.get(id);
    const sessionFile = live?.sessionFile ?? findParentSessionFile(bucket, id);
    if (!sessionFile) {
      throw new Error(`Agent '${id}' not found in this parent session.`);
    }

    const lock = readActiveLock(bucket, id);
    const persisted = parsePersistedSession(sessionFile, lock);

    if (live) {
      const baseActivity: Activity[] = persisted ? [...persisted.activity] : [];
      const now = Date.now();
      // Merge active in-flight tools (including nested tools not yet persisted)
      for (const active of live.activeTools.values()) {
        const elapsed = Math.max(0, now - active.startedAt);
        // If the persisted history already has a trailing "running" entry for this tool, update its durationMs
        const existingIdx = baseActivity.findIndex(
          (a) => "tool" in a && a.status === "running" && a.tool === active.tool && a.durationMs === undefined,
        );
        if (existingIdx >= 0) {
          const existing = baseActivity[existingIdx] as Extract<Activity, { tool: string }>;
          baseActivity[existingIdx] = { ...existing, durationMs: elapsed };
        } else {
          baseActivity.push({
            tool: active.tool,
            args: active.args,
            status: "running",
            durationMs: elapsed,
          });
        }
      }

      const current = this.currentToolInfo(live);
      return {
        id,
        prompt: truncate ? collapsePrompt(persisted?.prompt || live.prompt) : persisted?.prompt || live.prompt,
        status: "running",
        model: live.model,
        cwd: live.cwd,
        elapsedMs: Math.max(0, now - live.startedAt),
        turns: Math.max(persisted?.turns ?? 0, live.turns),
        ...(current ? { currentTool: current.tool, currentToolDurationMs: current.durationMs } : {}),
        sessionFile,
        agentsViewId: `pi:${id}`,
        activity: formatActivityWindow(baseActivity, limit, truncate),
      };
    }

    if (!persisted) {
      throw new Error(`Agent '${id}' session file could not be read.`);
    }

    return {
      id: persisted.id,
      prompt: truncate ? collapsePrompt(persisted.prompt) : persisted.prompt,
      status: persisted.status,
      ...(persisted.model ? { model: persisted.model } : {}),
      ...(persisted.cwd ? { cwd: persisted.cwd } : {}),
      ...(persisted.elapsedMs !== undefined ? { elapsedMs: persisted.elapsedMs } : {}),
      turns: persisted.turns,
      sessionFile: persisted.sessionFile,
      agentsViewId: persisted.agentsViewId,
      activity: formatActivityWindow(persisted.activity, limit, truncate),
    };
  }

  async steer(params: { id: string; message: string }): Promise<{
    id: string;
    accepted: boolean;
    disposition: "queued" | "handled";
  }> {
    const id = validateSessionId(params.id);
    const message = params.message?.trim();
    if (!message) throw new Error("message must be a non-empty string.");

    const live = this.liveRuns.get(id);
    if (!live) {
      throw new Error(`Agent '${id}' is not currently running.`);
    }

    const res = await live.rpc.steer(message);
    return { id, accepted: true, disposition: res.disposition };
  }

  async stop(params: { id: string }): Promise<{ id: string; stopped: boolean }> {
    const id = validateSessionId(params.id);
    const live = this.liveRuns.get(id);
    if (live) {
      live.explicitStop = true;
      this.clearRunTimers(live);
      // Clear pending input before aborting so queued guidance cannot restart work.
      try {
        await live.rpc.clearQueue();
      } catch {
        // ignore if already shutting down
      }
      try {
        await live.rpc.abort();
      } catch {
        // ignore if already shutting down
      }
      await live.rpc.shutdownOrderly(this.shutdownGraceMs);
      await live.completionPromise;
      return { id, stopped: true };
    }

    // Check for orphan lockfile from a prior parent process.
    const bucket = this.bucketDir;
    const sessionFile = findParentSessionFile(bucket, id);
    if (!sessionFile) {
      throw new Error(`Agent '${id}' not found in this parent session.`);
    }
    const lock = readActiveLock(bucket, id);
    // A PID can be reused. Only signal processes owned by this runtime.
    if (lock) throw new Error(`Agent '${id}' belongs to another runtime; cannot stop it here.`);
    return { id, stopped: false };
  }

  models(params: { showAll?: boolean } = {}): { defaultModel?: string; models: ModelListEntry[] } {
    return buildModelList(
      this.getRecommendedModels(),
      this.hooks.getAvailableModels(),
      Boolean(params.showAll),
    );
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const starting = [...this.launching];
    for (const rpc of starting) rpc.killNow();
    const runs = [...this.liveRuns.values()].filter(run => run.accepted);
    for (const run of runs) {
      run.explicitStop = true;
      this.clearRunTimers(run);
    }
    await Promise.allSettled(
      runs.map(async (run) => {
        try {
          await run.rpc.clearQueue(1_000);
        } catch {
          // ignore
        }
        try {
          await run.rpc.abort(1_000);
        } catch {
          // ignore
        }
        await run.rpc.shutdownOrderly(this.shutdownGraceMs);
      }),
    );
    await Promise.allSettled(starting.map(rpc => rpc.waitForExit()));
    this.liveRuns.clear();
    this.startingAgents.clear();
    this.activeSlots = 0;
  }

  // -------------------------------------------------------------------------
  // Internal launch & lifecycle handling
  // -------------------------------------------------------------------------

  private async launchAndAccept(opts: {
    id: string;
    runId: string;
    sessionFile: string;
    bucketDir: string;
    cwd: string;
    parentCwd: string;
    model: string;
    prompt: string;
    startedAt: number;
    args: string[];
    signal?: AbortSignal;
  }): Promise<void> {
    let resolveCompletion!: (result: AgentResult) => void;
    const completionPromise = new Promise<AgentResult>((resolve) => {
      resolveCompletion = resolve;
    });

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PI_SUBAGENT: "1",
      PI_SUBAGENT_DEPTH: "1",
      PI_SUBAGENT_REQUIRE_SANDBOX: "1",
      PI_SUBAGENT_SANDBOX_PROJECT_DIR: opts.parentCwd,
    };

    let run: LiveRun;
    const rpc = new RpcSubprocess({
      cwd: opts.cwd,
      args: opts.args,
      env: childEnv,
      executable: this.overrides.executable,
      onEvent: (event) => {
        if (run) this.handleRpcEvent(run, event);
      },
      onExit: (info) => {
        if (run?.accepted && this.liveRuns.get(run.id) === run) {
          this.finalizeRun(run, info);
        }
      },
    });

    run = {
      id: opts.id,
      runId: opts.runId,
      sessionFile: opts.sessionFile,
      bucketDir: opts.bucketDir,
      cwd: opts.cwd,
      model: opts.model,
      prompt: opts.prompt,
      startedAt: opts.startedAt,
      rpc,
      turns: 0,
      activeTools: new Map(),
      bashTimers: new Map(),
      incurredUsage: new Map(),
      waiters: 0,
      explicitStop: false,
      accepted: false,
      finalized: false,
      completionPromise,
      resolveCompletion,
    };

    let recordedLaunch = false;
    this.launching.add(rpc);
    try {
      if (rpc.pid) {
        writeLock(opts.bucketDir, opts.id, {
          pid: rpc.pid,
          runId: opts.runId,
          startedAt: opts.startedAt,
        });
        appendLifecycleEntry(opts.sessionFile, {
          runId: opts.runId,
          state: "running",
          startedAt: opts.startedAt,
          prompt: opts.prompt,
        });
        recordedLaunch = true;
      }
      const startupDeadline = Date.now() + this.startupTimeoutMs;
      const remainingMs = () => Math.max(1, startupDeadline - Date.now());

      if (opts.signal?.aborted) {
        throw new Error("Launch aborted before child started.");
      }

      // Readiness handshake: session_start (including sandbox init) runs before get_state responds.
      const state = await rpc.getState(remainingMs(), opts.signal);
      if (state.model) {
        run.model = `${state.model.provider}/${state.model.id}`;
        run.activityModel = state.model.id;
      }
      if (typeof state.thinkingLevel === "string") {
        run.thinkingLevel = state.thinkingLevel;
      }

      if (!rpc.isSandboxVerified) {
        const detail = rpc.sandboxFailureReason;
        throw new Error(
          detail
            ? `Child sandbox failed closed: ${detail}`
            : "Child did not report an active OS sandbox during startup; refusing to run unsandboxed.",
        );
      }

      // Register in liveRuns BEFORE sending prompt so fast events are captured cleanly.
      this.startingAgents.delete(opts.id);
      this.liveRuns.set(opts.id, run);

      const promptRes = await rpc.prompt(opts.prompt, remainingMs(), opts.signal);
      if (promptRes.disposition !== "started") {
        throw new Error(
          `Prompt was not started as an agent run (disposition='${promptRes.disposition}').`,
        );
      }

      run.accepted = true;
      this.updateFooter();

      // If the child already exited synchronously after prompt acceptance, finalize now.
      if (rpc.isExited && !run.finalized) {
        this.finalizeRun(run, await rpc.waitForExit());
      }
    } catch (err) {
      // Launch failed or was aborted before prompt acceptance: clean up partial child completely.
      this.liveRuns.delete(opts.id);
      this.clearRunTimers(run);
      rpc.killNow();
      await rpc.waitForExit();
      // Undo only our provisional marker, after the child can no longer write.
      if (recordedLaunch && !run.accepted) {
        appendLifecycleEntry(opts.sessionFile, {
          runId: opts.runId,
          state: "launch_rejected",
          startedAt: opts.startedAt,
        });
      }
      throw err;
    } finally {
      this.launching.delete(rpc);
    }
  }

  private handleRpcEvent(run: LiveRun, event: JsonAgentSessionEvent): void {
    switch (event.type) {
      case "message_end": {
        const msg = event.message as { role?: string };
        if (msg.role === "assistant") {
          const assistant = event.message as AssistantMessage;
          run.turns += 1;
          run.lastAssistantMessage = assistant;
          if (assistant.provider && assistant.model) {
            run.model = `${assistant.provider}/${assistant.model}`;
            run.activityModel = assistant.model;
          }
          if (typeof assistant.thinkingLevel === "string") {
            run.thinkingLevel = assistant.thinkingLevel;
          }
          if (assistant.usage) {
            this.recordIncurredUsage(run, assistant.provider, assistant.model, assistant.usage);
          }
        }
        break;
      }

      case "compaction_end": {
        if (event.result?.usage) {
          const [provider, ...rest] = run.model.split("/");
          const model = rest.join("/");
          if (provider && model) {
            this.recordIncurredUsage(run, provider, model, event.result.usage);
          }
        }
        break;
      }

      case "tool_execution_start": {
        const args =
          event.args && typeof event.args === "object" && !Array.isArray(event.args)
            ? (event.args as Record<string, unknown>)
            : {};
        run.activeTools.set(event.toolCallId, {
          toolCallId: event.toolCallId,
          tool: event.toolName,
          args,
          startedAt: Date.now(),
          parentToolCallId: event.parentToolCallId,
        });
        this.updateFooter();

        if (event.toolName === "bash") {
          this.startBashWarningTimer(run, event.toolCallId);
        }
        break;
      }

      case "tool_execution_end": {
        run.activeTools.delete(event.toolCallId);
        this.updateFooter();
        const timer = run.bashTimers.get(event.toolCallId);
        if (timer) {
          clearTimeout(timer);
          run.bashTimers.delete(event.toolCallId);
        }
        const toolResult = event.result as { usage?: Usage } | undefined;
        if (!event.parentToolCallId && toolResult?.usage) {
          const [provider, ...rest] = run.model.split("/");
          const model = rest.join("/");
          if (provider && model) {
            this.recordIncurredUsage(run, provider, model, toolResult.usage);
          }
        }
        break;
      }

      case "agent_settled": {
        this.clearRunTimers(run);
        run.settledResult = this.deriveSettledResult(run, Boolean(event.aborted));
        // Close stdin for orderly shutdown and reap the child.
        void run.rpc.shutdownOrderly(this.shutdownGraceMs);
        break;
      }

      default:
        break;
    }
  }

  private deriveSettledResult(run: LiveRun, aborted: boolean): AgentResult {
    if (run.explicitStop) {
      return { id: run.id, status: "cancelled" };
    }
    if (aborted) {
      return { id: run.id, status: "interrupted" };
    }
    const last = run.lastAssistantMessage;
    if (!last) {
      return { id: run.id, status: "completed", result: "" };
    }
    if (last.stopReason === "error") {
      return {
        id: run.id,
        status: "failed",
        error: last.errorMessage || "Model request failed.",
      };
    }
    if (last.stopReason === "aborted") {
      return { id: run.id, status: "interrupted" };
    }
    return {
      id: run.id,
      status: "completed",
      result: extractAssistantText(last),
    };
  }

  private finalizeRun(run: LiveRun, exitInfo: RpcExitInfo): void {
    if (run.finalized) return;
    run.finalized = true;
    this.clearRunTimers(run);
    run.activeTools.clear();

    let result: AgentResult;
    if (run.explicitStop) {
      result = { id: run.id, status: "cancelled" };
    } else if (run.settledResult) {
      result = run.settledResult;
    } else if (run.lastAssistantMessage?.stopReason === "error") {
      result = {
        id: run.id,
        status: "failed",
        error: run.lastAssistantMessage.errorMessage || "Model request failed.",
      };
    } else {
      const stderrTail = exitInfo.stderr.trim().slice(-400);
      const detail = exitInfo.spawnError
        ? exitInfo.spawnError.message
        : `Child process exited unexpectedly (code=${exitInfo.code ?? "null"}, signal=${exitInfo.signal ?? "null"})${
            stderrTail ? `: ${stderrTail}` : ""
          }`;
      result = { id: run.id, status: "failed", error: detail };
    }

    // Record newly incurred usage for this run (including failed/cancelled runs).
    for (const entry of run.incurredUsage.values()) {
      if (entry.usage.totalTokens > 0 || entry.usage.cost.total > 0) {
        try {
          this.hooks.appendUsage({
            kind: "subagent",
            provider: entry.provider,
            model: entry.model,
            usage: entry.usage,
            note: run.id,
          });
        } catch {
          // best-effort: never block completion on usage recording
        }
      }
    }

    // Write terminal lifecycle entry now that child process has exited.
    appendLifecycleEntry(run.sessionFile, {
      runId: run.runId,
      state: result.status,
      startedAt: run.startedAt,
      endedAt: Date.now(),
      ...(result.status === "completed" ? { result: result.result } : {}),
      ...(result.status === "failed" ? { error: result.error } : {}),
    });

    releaseLock(run.bucketDir, run.id, run.runId);
    this.liveRuns.delete(run.id);
    this.historyStatuses.set(run.id, result.status);
    this.releaseSlot();
    this.updateFooter();

    const hadWaiters = run.waiters > 0;
    run.resolveCompletion(result);

    if (!hadWaiters && !run.explicitStop && !this.shuttingDown) {
      try {
        this.hooks.sendMessage(
          {
            customType: "subagent-result",
            content: formatResultNotification(result),
            display: false,
            details: result,
          },
          { triggerTurn: true, deliverAs: "steer" },
        );
      } catch {
        // best-effort notification
      }
    }
  }

  private recordIncurredUsage(run: LiveRun, provider: string, model: string, usage: Usage): void {
    const key = `${provider}\0${model}`;
    const existing = run.incurredUsage.get(key);
    if (existing) {
      addUsage(existing.usage, usage);
    } else {
      run.incurredUsage.set(key, { provider, model, usage: cloneUsage(usage) });
    }
  }

  private startBashWarningTimer(run: LiveRun, toolCallId: string): void {
    if (run.bashTimers.has(toolCallId)) return;
    const timer = setTimeout(() => {
      run.bashTimers.delete(toolCallId);
      if (run.finalized || this.shuttingDown || !this.liveRuns.has(run.id)) return;
      try {
        this.hooks.sendMessage(
          {
            customType: "subagent-warning",
            content: formatBashWarning(run.id),
            display: false,
            details: { id: run.id, toolCallId },
          },
          { triggerTurn: true, deliverAs: "steer" },
        );
      } catch {
        // best-effort warning
      }
    }, this.bashWarningMs);
    run.bashTimers.set(toolCallId, timer);
  }

  private clearRunTimers(run: LiveRun): void {
    for (const timer of run.bashTimers.values()) {
      clearTimeout(timer);
    }
    run.bashTimers.clear();
  }

  private currentToolInfo(run: LiveRun): { tool: string; startedAt: number; durationMs: number } | undefined {
    let latest: ActiveToolCall | undefined;
    for (const t of run.activeTools.values()) {
      if (!latest || t.startedAt >= latest.startedAt) latest = t;
    }
    if (!latest) return undefined;
    return {
      tool: latest.tool,
      startedAt: latest.startedAt,
      durationMs: Math.max(0, Date.now() - latest.startedAt),
    };
  }
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("wait() cancelled by caller."));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("wait() cancelled by caller."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
