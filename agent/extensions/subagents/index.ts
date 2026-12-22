import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "typebox";
import { readSubagentModels } from "./config";
import { SubagentManager } from "./manager";
import { ActivityUi } from "../lib/activity";

const uiLabel = Type.Optional(Type.String({
  description: "Short task label for the user's UI, e.g. 'Review authentication'.",
}));

type Json = NonNullable<AgentToolResult<unknown>["structuredContent"]>;
const toJson = (v: unknown): Json => JSON.parse(JSON.stringify(v));

const PARENT_SYSTEM_INSTRUCTION =
  "Delegate independent work through `tools.agents` in code mode. Discover the API with `api(\"agents\")`. " +
  "Each agent starts with a fresh conversation, so give it a self-contained prompt. Always await `start()` or " +
  "`resume()` to confirm launch. Agents run independently and report back automatically, even if you end your turn. " +
  "Don't poll. Use `wait({ id })` only when a script needs the result directly.";

const AGENTS_NAMESPACE: ToolNamespace = {
  name: "agents",
  description:
    "Delegate independent work to persistent background Pi sub-agents (`start`, `resume`, `wait`, `list`, `inspect`, `steer`, `stop`, `models`).",
  instructions: [
    "Always await start() or resume() to confirm launch.",
    "Agents run in the background and report back automatically even if you end your turn. Don't poll.",
    "Use wait({ id }) only when a script needs the result directly.",
    "Use models() for recommended models or models({ showAll: true }) for all available provider/model IDs.",
  ].join("\n"),
};

// Shared TypeBox output schemas
const AgentResultSchema = Type.Union([
  Type.Object({
    id: Type.String(),
    status: Type.Literal("completed"),
    result: Type.String(),
  }),
  Type.Object({
    id: Type.String(),
    status: Type.Literal("failed"),
    error: Type.String(),
  }),
  Type.Object({
    id: Type.String(),
    status: Type.Literal("cancelled"),
  }),
  Type.Object({
    id: Type.String(),
    status: Type.Literal("interrupted"),
  }),
]);

const AgentStatusSchema = Type.Union([
  Type.Literal("starting"),
  Type.Literal("running"),
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("cancelled"),
  Type.Literal("interrupted"),
]);

const AgentSummarySchema = Type.Object({
  id: Type.String(),
  prompt: Type.String(),
  status: AgentStatusSchema,
  model: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()),
  elapsedMs: Type.Optional(Type.Number()),
  turns: Type.Number(),
  currentTool: Type.Optional(Type.String()),
  currentToolDurationMs: Type.Optional(Type.Number()),
});

const ActivitySchema = Type.Union([
  Type.Object({
    message: Type.String(),
  }),
  Type.Object({
    tool: Type.String(),
    args: Type.Record(Type.String(), Type.Unknown()),
    status: Type.Union([
      Type.Literal("running"),
      Type.Literal("completed"),
      Type.Literal("failed"),
      Type.Literal("cancelled"),
    ]),
    durationMs: Type.Optional(Type.Number()),
    output: Type.Optional(Type.String()),
  }),
]);

const AgentInspectSchema = Type.Object({
  id: Type.String(),
  prompt: Type.String(),
  status: AgentStatusSchema,
  model: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()),
  elapsedMs: Type.Optional(Type.Number()),
  turns: Type.Number(),
  currentTool: Type.Optional(Type.String()),
  currentToolDurationMs: Type.Optional(Type.Number()),
  sessionFile: Type.String(),
  agentsViewId: Type.String(),
  activity: Type.Array(ActivitySchema),
});

const ModelEntrySchema = Type.Object({
  id: Type.String(),
  provider: Type.String(),
  model: Type.String(),
  name: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
  recommended: Type.Optional(Type.Boolean()),
  thinkingLevels: Type.Array(Type.String()),
});

function structuredResult(data: unknown): AgentToolResult<undefined> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: toJson(data),
    details: undefined,
  };
}

export default function (pi: ExtensionAPI) {
  // No recursive delegation: children neither see the system prompt instruction
  // nor have the `agents` namespace registered.
  if (process.env.PI_SUBAGENT === "1" || Number(process.env.PI_SUBAGENT_DEPTH ?? "0") >= 1) {
    return;
  }

  let ctxRef: ExtensionContext | null = null;
  let ui: ActivityUi | undefined;
  let manager: SubagentManager | null = null;

  function ensureManager(ctx: ExtensionContext): SubagentManager {
    ctxRef = ctx;
    if (!manager) {
      if (ctx.mode === "tui") ui = new ActivityUi(ctx.ui, "subagents");
      manager = new SubagentManager({
        getAgentDir: () => getAgentDir(),
        getParentSessionId: () => ctxRef!.sessionManager.getSessionId(),
        linkSubagent: (child, parent) =>
          promisify(execFile)("agentsview", ["session", "parent", child, parent], { timeout: 5_000 }),
        getParentCwd: () => ctxRef!.cwd,
        getParentModel: () => ctxRef!.model,
        getAvailableModels: () => ctxRef!.modelRegistry.getAvailable(),
        sendMessage: (message, options) => pi.sendMessage(message, options),
        appendUsage: (record) => pi.appendUsage(record),
        onUiChange: ui?.update.bind(ui),
      });
    }
    return manager;
  }

  // Optional synchronous access for other extensions. The callback runs under the session lock.
  pi.events.on("subagents:with-inactive-session", data => {
    if (manager) {
      const request = data as { access?: SubagentManager["withInactiveSession"] };
      request.access = manager.withInactiveSession.bind(manager);
    }
  });

  pi.on("session_start", (_event, ctx) => {
    const cfg = readSubagentModels();
    if (cfg.status === "invalid") {
      ctx.ui.notify(`subagentModels config invalid: ${cfg.message}`, "warning");
    }
    const mgr = ensureManager(ctx);
    mgr.updateFooter();
  });

  pi.on("session_shutdown", async () => {
    const current = manager;
    manager = null;
    if (current) {
      await current.shutdown();
    }
    ui?.dispose();
    ui = undefined;
    ctxRef = null;
  });

  pi.on("before_agent_start", (event) => {
    if (event.systemPrompt.includes(PARENT_SYSTEM_INSTRUCTION)) return;
    return {
      systemPrompt: `${event.systemPrompt}\n\n${PARENT_SYSTEM_INSTRUCTION}`,
    };
  });

  // 1. start
  pi.registerTool({
    name: "agents__start",
    label: "agents.start",
    exposure: "codemode",
    namespace: AGENTS_NAMESPACE,
    description:
      "Start a fresh persistent child Pi session in the background. Give it a self-contained prompt. " +
      "Defaults to the parent working directory and configured recommended model. Resolves once the child accepts the prompt.",
    parameters: Type.Object({
      prompt: Type.String({ description: "Self-contained prompt for the child agent." }),
      uiLabel,
      model: Type.Optional(Type.String({ description: "Optional provider/model ID (any available model)." })),
      thinking: Type.Optional(Type.String({ description: "Optional thinking level supported by the model." })),
      cwd: Type.Optional(
        Type.String({ description: "Optional working directory (must be parent cwd or a descendant)." }),
      ),
    }),
    outputSchema: Type.Object({ id: Type.String() }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const result = await ensureManager(ctx).start(params, signal);
      return structuredResult(result);
    },
  });

  // 2. resume
  pi.registerTool({
    name: "agents__resume",
    label: "agents.resume",
    exposure: "codemode",
    namespace: AGENTS_NAMESPACE,
    description:
      "Run another turn in an inactive child session owned by this parent. Preserves its working directory and " +
      "inherits its model and thinking level unless overridden. New work is allowed, not just questions.",
    parameters: Type.Object({
      id: Type.String({ description: "Child session ID (e.g. 'sub-1a2b3c4d')." }),
      prompt: Type.String({ description: "Prompt for the next turn." }),
      uiLabel,
      model: Type.Optional(Type.String({ description: "Optional provider/model ID override." })),
      thinking: Type.Optional(Type.String({ description: "Optional thinking level override." })),
    }),
    outputSchema: Type.Object({ id: Type.String() }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const result = await ensureManager(ctx).resume(params, signal);
      return structuredResult(result);
    },
  });

  // 3. wait
  pi.registerTool({
    name: "agents__wait",
    label: "agents.wait",
    exposure: "codemode",
    namespace: AGENTS_NAMESPACE,
    description:
      "Return the current or most recent execution's structured result. Waits only if the child is still running. " +
      "Reading a result does not consume it; cancelling a wait never stops the child.",
    parameters: Type.Object({
      id: Type.String({ description: "Child session ID." }),
    }),
    outputSchema: AgentResultSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const result = await ensureManager(ctx).wait(params, signal);
      return structuredResult(result);
    },
  });

  // 4. list
  pi.registerTool({
    name: "agents__list",
    label: "agents.list",
    exposure: "codemode",
    namespace: AGENTS_NAMESPACE,
    description:
      "Summarise this parent's live and historical children, including after a restart. No transcripts or results.",
    parameters: Type.Object({}),
    outputSchema: Type.Object({
      agents: Type.Array(AgentSummarySchema),
    }),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const result = ensureManager(ctx).list();
      return structuredResult(result);
    },
  });

  // 5. inspect
  pi.registerTool({
    name: "agents__inspect",
    label: "agents.inspect",
    exposure: "codemode",
    namespace: AGENTS_NAMESPACE,
    description:
      "Return current or last known state, recent activity (oldest to newest), session file path, and AgentsView ID. " +
      "Works for live and persisted sessions.",
    parameters: Type.Object({
      id: Type.String({ description: "Child session ID." }),
      limit: Type.Optional(
        Type.Integer({ minimum: 0, description: "Most recent N activities to return (default 10, 0 for none)." }),
      ),
      truncate: Type.Optional(
        Type.Boolean({ description: "Cap individual text fields at 120 chars (default true)." }),
      ),
    }),
    outputSchema: AgentInspectSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = ensureManager(ctx).inspect(params);
      return structuredResult(result);
    },
  });

  // 6. steer
  pi.registerTool({
    name: "agents__steer",
    label: "agents.steer",
    exposure: "codemode",
    namespace: AGENTS_NAMESPACE,
    description:
      "Queue steering guidance for a running child through Pi. Reports acceptance, not compliance. Does not interrupt a hung command.",
    parameters: Type.Object({
      id: Type.String({ description: "Running child session ID." }),
      message: Type.String({ description: "Guidance message to queue." }),
    }),
    outputSchema: Type.Object({
      id: Type.String(),
      accepted: Type.Boolean(),
      disposition: Type.Union([Type.Literal("queued"), Type.Literal("handled")]),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await ensureManager(ctx).steer(params);
      return structuredResult(result);
    },
  });

  // 7. stop
  pi.registerTool({
    name: "agents__stop",
    label: "agents.stop",
    exposure: "codemode",
    namespace: AGENTS_NAMESPACE,
    description:
      "Cancel active work on a child, clear queued input, shut down the process, and retain its session history.",
    parameters: Type.Object({
      id: Type.String({ description: "Child session ID." }),
    }),
    outputSchema: Type.Object({
      id: Type.String(),
      stopped: Type.Boolean(),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await ensureManager(ctx).stop(params);
      return structuredResult(result);
    },
  });

  // 8. models
  pi.registerTool({
    name: "agents__models",
    label: "agents.models",
    exposure: "codemode",
    namespace: AGENTS_NAMESPACE,
    description:
      "List curated model recommendations and descriptions, or all available provider/model IDs with showAll: true, including supported thinking levels.",
    parameters: Type.Object({
      showAll: Type.Optional(Type.Boolean({ description: "List all available models across configured providers." })),
    }),
    outputSchema: Type.Object({
      defaultModel: Type.Optional(Type.String()),
      models: Type.Array(ModelEntrySchema),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = ensureManager(ctx).models(params);
      return structuredResult(result);
    },
  });
}
