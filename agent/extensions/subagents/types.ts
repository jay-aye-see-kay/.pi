import type { ThinkingLevel } from "@earendil-works/pi-ai";

export type AgentThinkingLevel = "off" | ThinkingLevel;

export type AgentStatus =
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type AgentResult =
  | { id: string; status: "completed"; result: string }
  | { id: string; status: "failed"; error: string }
  | { id: string; status: "cancelled" }
  | { id: string; status: "interrupted" };

export type Activity =
  | { message: string }
  | {
      tool: string;
      args: Record<string, unknown>;
      status: "running" | "completed" | "failed" | "cancelled";
      durationMs?: number;
      output?: string;
    };

export interface AgentSummary {
  id: string;
  prompt: string;
  status: AgentStatus;
  model?: string;
  cwd?: string;
  elapsedMs?: number;
  turns: number;
  currentTool?: string;
  currentToolDurationMs?: number;
}

export interface AgentInspect extends AgentSummary {
  sessionFile: string;
  agentsViewId: string;
  activity: Activity[];
}

export interface RecommendedModel {
  id: string;
  description: string;
}

export type SubagentModelsConfig =
  | { status: "absent"; models: [] }
  | { status: "invalid"; message: string; models: [] }
  | { status: "ok"; models: RecommendedModel[] };

export interface ModelListEntry {
  id: string;
  provider: string;
  model: string;
  name?: string;
  description?: string;
  recommended?: boolean;
  thinkingLevels: AgentThinkingLevel[];
}

export interface SubagentRunLifecycleEntry {
  runId: string;
  state: "running" | "launch_rejected" | "completed" | "failed" | "cancelled" | "interrupted";
  startedAt: number;
  endedAt?: number;
  prompt?: string;
  result?: string;
  error?: string;
}

export const SESSION_ID_RE = /^sub-[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;
export const SUBAGENT_RUN_ENTRY_TYPE = "subagent-run";
export const MAX_CONCURRENT_AGENTS = 8;
export const BASH_WARNING_MS = 5 * 60_000;
export const STARTUP_TIMEOUT_MS = 30_000;
export const SHUTDOWN_GRACE_MS = 5_000;
export const TRUNCATE_MAX_CHARS = 120;
