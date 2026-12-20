import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";

function loadVerbs(): string[] {
  try {
    const data: unknown = JSON.parse(readFileSync(new URL("../spinner-verbs.json", import.meta.url), "utf8"));
    if (Array.isArray(data)) {
      return [...new Set(data.filter((v): v is string => typeof v === "string").map(v => v.trim()).filter(Boolean))];
    }
  } catch {
    // A missing or malformed list leaves Pi's default working message alone.
  }
  return [];
}

export default function (pi: ExtensionAPI) {
  const verbs = loadVerbs();
  if (!verbs.length) return;

  let bag: string[] = [];
  let last: string | undefined;
  let nextChangeAt = 0;
  pi.on("turn_start", (_, ctx) => {
    if (ctx.mode !== "tui") return;
    const now = performance.now();
    if (now < nextChangeAt) return;

    if (!bag.length) {
      bag = [...verbs];
      for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [bag[i], bag[j]] = [bag[j], bag[i]];
      }
      // Avoid repeating the previous bag's final phrase on the next turn.
      if (bag.at(-1) === last) bag.reverse();
    }
    last = bag.pop();
    ctx.ui.setWorkingMessage(last);
    nextChangeAt = now + 5_000;
  });
}
