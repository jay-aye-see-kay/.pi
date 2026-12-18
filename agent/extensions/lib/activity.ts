import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { sectionBadge } from "./section-badge";

type Kind = "jobs" | "subagents";

// Match pi-tui's Loader without giving each row its own timer.
const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const FRAME_MS = 80;

export interface ActivityState {
  counts: { running: number; completed: number; failed: number; cancelled: number };
  active: {
    id: string;
    uiLabel: string;
    startedAt: number;
    starting?: boolean;
    model?: string;
    thinkingLevel?: string;
    currentTool?: string;
    currentToolStartedAt?: number;
  }[];
}

function footer(theme: Theme, counts: ActivityState["counts"]) {
  const parts = [
    counts.running && theme.fg("mdLink", ` ${counts.running}`),
    counts.completed && theme.fg("success", ` ${counts.completed}`),
    counts.failed && theme.fg("error", ` ${counts.failed}`),
    counts.cancelled && theme.fg("dim", `⊘ ${counts.cancelled}`),
  ].filter(Boolean);
  return parts.length ? `${sectionBadge(theme, "")} ${parts.join(" ")}` : undefined;
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

function singleLine(value: string) {
  return stripVTControlCharacters(value).replace(/[\p{Cc}\s]+/gu, " ").trim();
}

function column(text: string, width: number) {
  const value = truncateToWidth(text, width, "…");
  return value + " ".repeat(Math.max(0, width - visibleWidth(value)));
}

function renderRows(active: ActivityState["active"], theme: Theme, width: number) {
  const now = Date.now();
  const frame = FRAMES[Math.floor(now / FRAME_MS) % FRAMES.length];
  const spinner = theme.fg("mdLink", `${frame}  `);
  const modelWidth = width >= 72 && active.some((row) => row.model) ? Math.floor(width * 0.3) : 0;
  const toolWidth = width < 40 ? 0 : Math.floor((width - modelWidth) * 0.32);
  return active.map((agent) => {
    const label = singleLine(agent.uiLabel) || agent.id;
    const elapsed = duration(now - agent.startedAt).padStart(6); // 99m59s
    const prefix = spinner + theme.fg("muted", elapsed) + "  ";
    const labelWidth = width - visibleWidth(prefix) - modelWidth - toolWidth;
    if (labelWidth < 2) return truncateToWidth(spinner + label, width, "…");

    let model = "";
    if (modelWidth) {
      const effort = agent.thinkingLevel ? `:${agent.thinkingLevel}` : "";
      const name = truncateToWidth(singleLine(agent.model ?? ""), modelWidth - visibleWidth(effort) - 1, "…");
      model = column(theme.fg("muted", name) + theme.fg("dim", effort), modelWidth);
    }

    let activity = agent.starting ? "starting" : singleLine(agent.currentTool ?? "");
    const toolMs = now - (agent.currentToolStartedAt ?? now);
    if (agent.currentTool && toolMs >= 3000) activity += theme.fg("dim", ` · ${duration(toolMs)}`);
    return prefix + column(label, labelWidth - 1) + " " + model +
      (toolWidth ? theme.fg("muted", column(activity, toolWidth)) : "");
  });
}

export class ActivityUi {
  private ui: ExtensionContext["ui"];
  private active: ActivityState["active"] = [];
  private redraw?: () => void;
  private status?: string;

  private kind: Kind;

  constructor(ui: ExtensionContext["ui"], kind: Kind) {
    this.kind = kind;
    this.ui = ui;
  }

  update({ active, counts }: { active: ActivityState["active"]; counts?: ActivityState["counts"] }) {
    const status = counts && footer(this.ui.theme, counts);
    if (this.status !== status) {
      this.status = status;
      this.ui.setStatus(this.kind, status);
    }
    this.active = active;
    if (!active.length) {
      if (this.redraw) this.ui.setWidget(this.kind, undefined);
    } else if (this.redraw) {
      this.redraw();
    } else {
      this.ui.setWidget(this.kind, (tui, theme) => {
        this.redraw = () => tui.requestRender();
        const timer = setInterval(this.redraw, FRAME_MS);
        return {
          render: (width) => renderRows(this.active, theme, Math.min(width, this.kind === "subagents" ? 100 : 80)),
          invalidate() {},
          dispose: () => {
            clearInterval(timer);
            this.redraw = undefined;
          },
        };
      }, { placement: "belowEditor" });
    }
  }

  dispose() {
    this.ui.setWidget(this.kind, undefined);
    if (this.status) this.ui.setStatus(this.kind, undefined);
  }
}
