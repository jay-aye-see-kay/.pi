import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";

type Pattern = { templates: string[]; words: Record<string, string[]> };
type PoolConfig = { weight: number } & ({ patterns: Pattern[] } | { phrases: string[] });
type Pool = { name: string; weight: number; phrases: string[] };

function expand(patterns: Pattern[]): string[] {
  return patterns.flatMap(({ templates, words }) => templates.flatMap(template => {
    let phrases = [template];
    // A repeated slot (e.g. "Retrying the {thing} after the {thing}") binds once.
    for (const slot of new Set(template.match(/\{[\w-]+\}/g))) {
      const choices = words[slot.slice(1, -1)];
      phrases = phrases.flatMap(p => choices.map(choice => p.replaceAll(slot, choice)));
    }
    return phrases;
  }));
}

export function loadPools(): Pool[] {
  const pools: Pool[] = [];
  const seen = new Set<string>();
  function add(name: string, weight: number, values: unknown) {
    if (!Array.isArray(values)) return;
    const phrases: string[] = [];
    for (const value of values) {
      const phrase = typeof value === "string" && value.trim();
      if (!phrase || seen.has(phrase)) continue;
      seen.add(phrase);
      phrases.push(phrase);
    }
    if (phrases.length) pools.push({ name, weight, phrases });
  }

  try {
    const data: Record<string, PoolConfig> = JSON.parse(
      readFileSync(new URL("../spinner-verbs.json", import.meta.url), "utf8"),
    );
    for (const [name, pool] of Object.entries(data)) {
      if (!Number.isFinite(pool.weight) || pool.weight <= 0) continue;
      add(name, pool.weight, "patterns" in pool ? expand(pool.patterns) : pool.phrases);
    }
  } catch {
    // Leave Pi's default spinner in place if the vocabulary can't be loaded.
    return [];
  }
  return pools;
}

export function makePicker(pools: Pool[]) {
  const bags = pools.map(pool => ({ ...pool, bag: [] as string[] }));
  const total = pools.reduce((sum, pool) => sum + pool.weight, 0);
  let last: string | undefined;
  return () => {
    let roll = Math.random() * total;
    const pool = bags.find(p => (roll -= p.weight) < 0)!;
    const { bag, phrases } = pool;
    if (!bag.length) {
      bag.push(...phrases);
      for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [bag[i], bag[j]] = [bag[j], bag[i]];
      }
      if (bag.at(-1) === last) bag.reverse();
    }
    last = bag.pop()!;
    return last;
  };
}

export default function (pi: ExtensionAPI) {
  const pools = loadPools();
  if (!pools.length) return;
  const pick = makePicker(pools);
  let nextChangeAt = 0;
  pi.on("turn_start", (_, ctx) => {
    if (ctx.mode !== "tui") return;
    const now = performance.now();
    if (now < nextChangeAt) return;
    ctx.ui.setWorkingMessage(pick());
    nextChangeAt = now + 5_000;
  });
}
