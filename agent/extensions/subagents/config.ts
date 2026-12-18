import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentThinkingLevel, ModelListEntry, RecommendedModel, SubagentModelsConfig } from "./types";

const THINKING_LEVELS: readonly AgentThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function isValidThinkingLevel(value: string): value is AgentThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Read & validate `subagentModels` from `<agentDir>/settings.json`.
 * Recommendations are NOT an allowlist: any available `provider/model` ID is accepted.
 */
export function readSubagentModels(agentDir = getAgentDir()): SubagentModelsConfig {
  let parsed: { subagentModels?: unknown };
  try {
    parsed = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
  } catch {
    return { status: "absent", models: [] };
  }
  const raw = parsed.subagentModels;
  if (raw === undefined) return { status: "absent", models: [] };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      status: "invalid",
      message: "subagentModels must be an object mapping provider/model IDs to descriptions.",
      models: [],
    };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) {
    return { status: "invalid", message: "subagentModels must list at least one model.", models: [] };
  }
  const bad = entries.filter(([, desc]) => typeof desc !== "string" || !desc.trim());
  if (bad.length > 0) {
    return {
      status: "invalid",
      message: `subagentModels needs a non-empty description for: ${bad.map(([id]) => id).join(", ")}.`,
      models: [],
    };
  }
  const models: RecommendedModel[] = entries.map(([id, desc]) => ({
    id: id.trim(),
    description: (desc as string).trim(),
  }));
  return { status: "ok", models };
}

export function parseProviderModel(spec: string): { provider: string; modelId: string } {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new Error(`Invalid model '${spec}'. Expected 'provider/model' format.`);
  }
  return {
    provider: trimmed.slice(0, slash),
    modelId: trimmed.slice(slash + 1),
  };
}

export function formatProviderModel(model: Pick<Model<Api>, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

export function resolveAndValidateModel(
  spec: string,
  availableModels: readonly Model<Api>[],
): Model<Api> {
  const { provider, modelId } = parseProviderModel(spec);
  const found = availableModels.find((m) => m.provider === provider && m.id === modelId);
  if (!found) {
    throw new Error(
      `Model '${provider}/${modelId}' is not available in configured providers. Use tools.agents.models({ showAll: true }) to list available models.`,
    );
  }
  return found;
}

export function validateThinkingLevel(level: string, model: Model<Api>): AgentThinkingLevel {
  if (!isValidThinkingLevel(level)) {
    throw new Error(
      `Invalid thinking level '${level}'. Valid levels: ${THINKING_LEVELS.join(", ")}.`,
    );
  }
  const supported = getSupportedThinkingLevels(model);
  if (!supported.includes(level)) {
    throw new Error(
      `Thinking level '${level}' is not supported by ${formatProviderModel(model)}. Supported levels: ${supported.join(", ")}.`,
    );
  }
  return level;
}

export function buildModelList(
  recommended: readonly RecommendedModel[],
  availableModels: readonly Model<Api>[],
  showAll: boolean,
): { defaultModel?: string; models: ModelListEntry[] } {
  const availableByKey = new Map<string, Model<Api>>();
  for (const m of availableModels) {
    availableByKey.set(formatProviderModel(m), m);
  }
  const recMap = new Map<string, string>();
  for (const r of recommended) {
    recMap.set(r.id, r.description);
  }

  const defaultModel = recommended[0]?.id;

  if (!showAll) {
    const models: ModelListEntry[] = recommended.map((r) => {
      const parsed = (() => {
        try {
          return parseProviderModel(r.id);
        } catch {
          return { provider: "", modelId: r.id };
        }
      })();
      const avail = availableByKey.get(r.id);
      return {
        id: r.id,
        provider: avail?.provider ?? parsed.provider,
        model: avail?.id ?? parsed.modelId,
        ...(avail?.name ? { name: avail.name } : {}),
        description: r.description,
        recommended: true,
        thinkingLevels: avail ? getSupportedThinkingLevels(avail) : [],
      };
    });
    return { ...(defaultModel ? { defaultModel } : {}), models };
  }

  const models: ModelListEntry[] = availableModels.map((m) => {
    const key = formatProviderModel(m);
    const desc = recMap.get(key);
    return {
      id: key,
      provider: m.provider,
      model: m.id,
      ...(m.name ? { name: m.name } : {}),
      ...(desc ? { description: desc, recommended: true } : {}),
      thinkingLevels: getSupportedThinkingLevels(m),
    };
  });
  return { ...(defaultModel ? { defaultModel } : {}), models };
}
