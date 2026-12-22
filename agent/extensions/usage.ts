/**
 * Usage Extension
 *
 * `/usage` shows plan usage and rate limits for every subscription you are
 * signed in to on this machine, in one box.
 *
 * Sources are adapters in lib/usage-sources.ts. Each runs in parallel and a
 * failing one is shown in place rather than hiding the rest. The report is a
 * custom entry: it renders in the transcript and stays out of the LLM context.
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { join } from "node:path";
import {
  collectUsage,
  renderLines,
  type Line,
  type Snapshot,
  type Tone,
} from "./lib/usage-sources";

const ENTRY_TYPE = "usage";

const TONE_COLORS: Record<Tone, Parameters<Theme["fg"]>[0]> = {
  title: "accent",
  body: "customMessageText",
  dim: "dim",
  warn: "warning",
  bad: "error",
  info: "muted",
};

/** The custom-message box, used for both the report and the "fetching" widget. */
function makeBox(theme: Theme, lines: Line[]) {
  const box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));
  for (const line of lines) {
    if (line.segments.length === 0) {
      box.addChild(new Spacer(1));
    } else {
      box.addChild(new Text(line.segments.map((s) => theme.fg(TONE_COLORS[s.tone], s.text)).join(""), 0, 0));
    }
  }
  return box;
}

export default function (pi: ExtensionAPI) {
  pi.registerEntryRenderer(ENTRY_TYPE, (entry, _options, theme) => makeBox(theme, renderLines(entry.data as Snapshot)));

  pi.registerCommand("usage", {
    description: "Show plan usage and rate limits (GitHub Copilot, OpenCode Go, Claude)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;

      ctx.ui.setWidget(ENTRY_TYPE, (_tui, theme) =>
        makeBox(theme, [{ segments: [{ text: "Fetching usage…", tone: "body" }] }]),
      );
      try {
        const snapshot = await collectUsage({
          authPath: join(getAgentDir(), "auth.json"),
          apiKey: (provider) => ctx.modelRegistry.getApiKeyForProvider(provider),
          signal: ctx.signal,
        });
        if (snapshot.sections.length === 0 && snapshot.others.length === 0) {
          ctx.ui.notify("No signed-in providers found in auth.json or the Claude Code login.", "info");
          return;
        }
        pi.appendEntry(ENTRY_TYPE, snapshot);
      } finally {
        ctx.ui.setWidget(ENTRY_TYPE, undefined);
      }
    },
  });
}
