import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { sep } from "node:path";
import { stripVTControlCharacters } from "node:util";

function row(left: string, right: string, width: number) {
  const space = width - visibleWidth(right);
  if (space < 3) return truncateToWidth(right, width, "…");
  const start = truncateToWidth(left, space - 2, "…");
  return start + " ".repeat(space - visibleWidth(start)) + right;
}

function windowSize(tokens: number) {
  if (tokens >= 1_000_000) return (tokens / 1_000_000).toFixed(1) + "M";
  return tokens >= 1000 ? Math.round(tokens / 1000) + "k" : String(tokens);
}

// Match Pi's session-wide total, including subagents and pre-compaction usage.
function sessionCost(ctx: ExtensionContext) {
  let total = 0;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "message") {
      const m = entry.message;
      if (m.role === "assistant" || m.role === "toolResult") total += m.usage?.cost.total ?? 0;
    } else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
      total += entry.usage?.cost.total ?? 0;
    }
  }
  return total;
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setFooter((tui, theme, data) => {
      const session = ctx.sessionManager;
      const home = homedir();
      const cwd = session.getCwd();
      const path = cwd === home || cwd.startsWith(home + sep) ? "~" + cwd.slice(home.length) : cwd;
      let cached: { leaf: string | null; model: typeof ctx.model; cost: number; usage: ReturnType<typeof ctx.getContextUsage> } | undefined;

      return {
        dispose: data.onBranchChange(() => tui.requestRender()),
        invalidate() { cached = undefined; },
        render(width) {
          const model = ctx.model;
          const leaf = session.getLeafId();
          // The widget redraws every second. Don't rescan the session on each frame.
          if (!cached || cached.leaf !== leaf || cached.model !== model) {
            cached = { leaf, model, cost: sessionCost(ctx), usage: ctx.getContextUsage() };
          }
          const { usage, cost } = cached;
          const branch = data.getGitBranch();
          const name = session.getSessionName();
          const clean = (value: string) => stripVTControlCharacters(value).replace(/[\r\n\t]/g, " ");
          const title = clean(path + (branch ? ` (${branch})` : "")) +
            (name ? theme.fg("dim", ` • ${clean(name)}`) : "");
          const level = pi.getThinkingLevel();
          const modelText = (model?.id ?? "no-model") +
            (model?.reasoning ? theme.fg("dim", ` • ${level === "off" ? "thinking off" : level}`) : "");

          const statuses = [...data.getExtensionStatuses()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, text]) => text.replace(/[\r\n\t]/g, " "))
            .join("   ");
          const sub = model && (model.provider === "kimi-coding" ||
            (ctx.modelRegistry.isUsingOAuth(model) && ctx.modelRegistry.getProvider(model.provider)?.auth.oauth?.isSubscription));
          const price = cost || sub ? `$${cost.toFixed(3)}${sub ? " (sub)" : ""} ` : "";
          const percent = usage?.percent;
          const context = percent == null ? "?" : percent.toFixed(1) + "%";
          const limit = windowSize(usage?.contextWindow ?? model?.contextWindow ?? 0);
          const highlighted = (percent ?? 0) > 90 ? theme.fg("error", context) :
            (percent ?? 0) > 70 ? theme.fg("warning", context) : context;
          const stats = theme.fg("dim", price) + highlighted + theme.fg("dim", `/${limit}`);
          return [
            row(title, modelText, width),
            row(statuses, stats, width),
          ];
        },
      };
    });
  });
}
