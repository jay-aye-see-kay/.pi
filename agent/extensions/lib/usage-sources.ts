/**
 * Plan usage and rate limits for the `/usage` command (usage.ts).
 *
 * One adapter per subscription that reports usage. Each adapter takes pi's
 * credential and returns a Section; collectUsage() finds credentials, runs the
 * adapters in parallel and never throws, so one failing source cannot hide the
 * others. Everything here is plain functions over injectable I/O so the tests
 * run offline.
 *
 * Never put a credential in a Section: sections are persisted in the session
 * file, and that gets shared.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { claudeEnv } from "./claude-env";

const execFileAsync = promisify(execFile);

const HTTP_TIMEOUT_MS = 15_000;
const CLAUDE_TIMEOUT_MS = 20_000;

/** One metered limit, drawn as a bar plus its tail text. */
export interface Meter {
  label: string;
  /** Percent of the limit used (0-100), when the source reports one. */
  used?: number;
  /** Tail text after the bar, e.g. "66,364 / 100,000 used". */
  text: string;
  /** Epoch ms when the window resets. */
  resetsAt?: number;
}

/** One provider's block in the report. */
export interface Section {
  title: string;
  /** Dim text after the title: plan, account, sign-in type. */
  note?: string;
  meters: Meter[];
  /** Extra lines under the meters. */
  notes: string[];
  /** Why the source could not be read; shown instead of meters. */
  error?: string;
}

/** Everything `/usage` shows. */
export interface Snapshot {
  at: number;
  sections: Section[];
  /** Credentialled providers with no usage API to report from. */
  others: string[];
}

/** A report line as coloured segments; an empty line is a spacer. */
export interface Line {
  segments: { text: string; tone: Tone }[];
}

export type Tone = "title" | "body" | "dim" | "warn" | "bad" | "info";

/** The I/O the collectors need. Optional fields have real defaults. */
export interface UsageEnv {
  /** Path to pi's auth.json. */
  authPath: string;
  /** Resolves a provider's API key the way pi does (`!command`, `$VAR`, literal). */
  apiKey: (provider: string) => Promise<string | undefined>;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  now?: number;
  /** Asks the Claude Code CLI for plan usage; undefined when it isn't installed. */
  claudeUsage?: (signal?: AbortSignal) => Promise<unknown>;
}

const BAR_WIDTH = 20;
const MIN_LABEL_WIDTH = 16;

// ---------------------------------------------------------------------------
// Shared helpers

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** "premium_interactions" -> "premium interactions". */
function humanize(name: string): string {
  return name.replace(/[_-]+/g, " ");
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function brief(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t && !/^<!doctype|^<html/i.test(t) ? `: ${t.slice(0, 160)}` : "";
}

/** Epoch ms from an ISO string, an epoch-seconds number or an epoch-ms number. */
function toEpochMs(value: unknown): number | undefined {
  if (typeof value === "string" && value) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : ms;
  }
  const n = num(value);
  if (n === undefined || n <= 0) return undefined;
  return n < 1e12 ? n * 1000 : n;
}

async function getJson(
  env: UsageEnv,
  url: string,
  headers: Record<string, string>,
  secrets: string[],
): Promise<unknown> {
  const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  const doFetch = env.fetch ?? fetch;
  const res = await doFetch(url, {
    headers: { Accept: "application/json", ...headers },
    signal: env.signal ? AbortSignal.any([env.signal, timeout]) : timeout,
  });
  const text = await res.text();
  const redact = (s: string) => secrets.reduce((acc, secret) => acc.replaceAll(secret, "…"), s);
  if (!res.ok) throw new Error(redact(`HTTP ${res.status}${brief(text)}`));
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(redact(`HTTP ${res.status}: response is not JSON${brief(text)}`));
  }
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Local 24-hour clock time, "14:31". */
export function clock(at: number): string {
  const d = new Date(at);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * `resets 14:31 (in 2h 13m)` for windows under a day (`tomorrow 01:31` when it
 * crosses midnight), `resets Mon 28 Dec (in 5d 13h)` beyond.
 */
export function formatReset(at: number, now: number): string {
  const mins = Math.round((at - now) / 60_000);
  let until: string;
  if (at <= now) until = "now";
  else if (mins < 60) until = `in ${Math.max(1, mins)}m`;
  else if (mins < 24 * 60) until = `in ${Math.floor(mins / 60)}h ${mins % 60}m`;
  else until = `in ${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`;
  const d = new Date(at);
  let absolute: string;
  if (mins < 24 * 60) {
    absolute = new Date(now).toDateString() === d.toDateString() || at <= now ? clock(at) : `tomorrow ${clock(at)}`;
  } else {
    absolute = `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]} ${d.getDate()} ${
      ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]
    }`;
  }
  return `resets ${absolute} (${until})`;
}

function emptySection(title: string, note?: string): Section {
  return { title, note, meters: [], notes: [] };
}

// ---------------------------------------------------------------------------
// GitHub Copilot
//
// GitHub's own seat/quota endpoint, which pi does not surface. It accepts the
// long-lived user-to-server token pi stores as `refresh` (the short-lived
// Copilot bearer in `access` gets a 401). Enterprise-managed accounts live on
// their own API host; pi stores that as the credential's `enterpriseUrl`.

const COPILOT_HEADERS: Record<string, string> = {
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
};

/** "company.ghe.com" or "https://company.ghe.com/" -> "company.ghe.com". */
function normalizeDomain(input: string): string | undefined {
  const host = input.trim().replace(/^https?:\/\//i, "").split("/")[0];
  return host || undefined;
}

export function copilotUsageUrl(credential: Obj): string {
  const domain = str(credential.enterpriseUrl) ? normalizeDomain(credential.enterpriseUrl as string) : undefined;
  return `https://api.${domain ?? "github.com"}/copilot_internal/user`;
}

export function parseCopilotUsage(user: unknown): Pick<Section, "note" | "meters" | "notes"> {
  const u = obj(user) ?? {};
  const plan = str(u.copilot_plan) ?? str(u.access_type_sku);
  const orgs = Array.isArray(u.organization_login_list) ? u.organization_login_list.map(String).join(", ") : undefined;
  const note = [plan, orgs, str(u.login)].filter(Boolean).join(" · ");

  const meters: Meter[] = [];
  const unlimited: string[] = [];
  for (const [name, raw] of Object.entries(obj(u.quota_snapshots) ?? {})) {
    const q = obj(raw) ?? {};
    if (q.unlimited) {
      unlimited.push(humanize(name));
      continue;
    }
    const entitlement = num(q.entitlement);
    const remaining = num(q.remaining);
    const used =
      num(q.credits_used) ??
      (entitlement !== undefined && remaining !== undefined ? entitlement - remaining : undefined);
    if (used === undefined) continue;
    const percentRemaining = num(q.percent_remaining);
    const usedPct =
      percentRemaining !== undefined
        ? 100 - percentRemaining
        : entitlement && entitlement > 0
          ? (used / entitlement) * 100
          : undefined;
    let text =
      entitlement && entitlement > 0 ? `${fmtInt(used)} / ${fmtInt(entitlement)} used` : `${fmtInt(used)} used`;
    if (q.overage_permitted && (num(q.overage_count) ?? 0) > 0) {
      text += ` (+${fmtInt(q.overage_count as number)} overage)`;
    }
    meters.push({ label: humanize(name), used: usedPct, text });
  }

  const notes: string[] = [];
  if (unlimited.length > 0) notes.push(`${unlimited.join(", ")}: unlimited`);
  if (meters.length === 0 && unlimited.length === 0) notes.push("no quotas reported for this seat");

  return { note: note || undefined, meters, notes };
}

async function copilotSection(credential: Obj, env: UsageEnv): Promise<Section> {
  const token = str(credential.refresh);
  const section = emptySection("GitHub Copilot");
  if (!token) {
    section.error = "no token in auth.json; run /login github-copilot";
    return section;
  }
  const user = await getJson(env, copilotUsageUrl(credential), { ...COPILOT_HEADERS, Authorization: `Bearer ${token}` }, [token]);
  Object.assign(section, parseCopilotUsage(user));
  const reset = toEpochMs(obj(user)?.quota_reset_date_utc) ?? toEpochMs(obj(user)?.quota_reset_date);
  if (reset !== undefined) section.notes.push(formatReset(reset, env.now ?? Date.now()).replace(/^resets/, "quota resets"));
  return section;
}

// ---------------------------------------------------------------------------
// OpenCode Go
//
// The Go plan reports rolling, weekly and monthly windows as a percentage
// used. The same key also works on OpenCode Zen, which is pay-as-you-go and
// has no limits to report.

const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

export function parseOpenCodeGoUsage(body: unknown): Meter[] {
  const root = obj(body) ?? {};
  const windows = obj(root.usage) ?? root;
  const meters: Meter[] = [];
  for (const [name, raw] of Object.entries(windows)) {
    const w = obj(raw);
    const percent = w ? num(w.percent) : undefined;
    if (w === undefined || percent === undefined) continue;
    const status = str(w.status);
    const reset = toEpochMs(w.resetsAt) ?? toEpochMs(w.resets_at);
    const meter: Meter = {
      label: humanize(name),
      used: percent,
      text: `${100 - Math.round(percent)}% left${status && status !== "ok" ? ` · ${status}` : ""}`,
    };
    if (reset !== undefined) meter.resetsAt = reset;
    meters.push(meter);
  }
  return meters;
}

async function openCodeGoSection(_credential: Obj, env: UsageEnv): Promise<Section> {
  const section = emptySection("OpenCode Go");
  const key = await env.apiKey("opencode-go");
  if (!key) {
    section.error = "API key did not resolve; run /login opencode-go";
    return section;
  }
  const body = await getJson(env, OPENCODE_GO_USAGE_URL, { Authorization: `Bearer ${key}` }, [key]);
  section.meters = parseOpenCodeGoUsage(body);
  if (section.meters.length === 0) section.notes.push("the usage endpoint returned no limits");
  return section;
}

// ---------------------------------------------------------------------------
// Claude
//
// Limits come from the Claude Code CLI, which owns its login and keeps the
// token fresh, so no Claude credential is read here. `get_usage` is the control
// request behind the Agent SDK's (experimental) usage call: it is answered
// without a model turn, but is undocumented, so parse it tolerantly.

const CLAUDE_USAGE_REQUEST = { type: "control_request", request_id: "usage", request: { subtype: "get_usage" } };

const CLAUDE_USAGE_ARGS = [
  "-p",
  "--safe-mode", // no plugins, hooks, skills or CLAUDE.md; auth still works
  "--setting-sources", "",
  "--strict-mcp-config", // and no --mcp-config: no MCP servers
  "--no-session-persistence",
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  "--verbose",
];

const CLAUDE_LIMITS: Record<string, string> = {
  session: "session (5h)",
  weekly_all: "7-day",
  weekly_scoped: "7-day",
};

/** The `get_usage` payload from the CLI's stream-json output. */
export function readClaudeResponse(stdout: string): unknown {
  for (const line of stdout.split("\n")) {
    let event: Obj | undefined;
    try {
      event = obj(JSON.parse(line));
    } catch {
      continue; // blank or non-JSON line
    }
    const response = event?.type === "control_response" ? obj(event.response) : undefined;
    if (!response) continue;
    if (response.subtype !== "success") {
      throw new Error(`Claude Code refused the usage request${brief(str(response.error) ?? "")}`);
    }
    return response.response;
  }
  throw new Error("Claude Code did not answer the usage request; it may have changed in this version");
}

async function defaultClaudeUsage(signal?: AbortSignal): Promise<unknown> {
  const run = execFileAsync("claude", CLAUDE_USAGE_ARGS, {
    cwd: tmpdir(),
    env: claudeEnv(),
    signal,
    timeout: CLAUDE_TIMEOUT_MS,
  });
  run.child.stdin?.on("error", () => {}); // claude exited early; the run itself reports why
  run.child.stdin?.end(`${JSON.stringify(CLAUDE_USAGE_REQUEST)}\n`);
  try {
    return readClaudeResponse((await run).stdout);
  } catch (err) {
    const e = err as { code?: unknown; killed?: boolean; stderr?: string };
    if (e.code === "ENOENT") return undefined;
    if (e.killed) throw new Error("`claude` timed out");
    if (typeof e.code === "number") throw new Error(`\`claude\` exited with ${e.code}${brief(e.stderr ?? "")}`);
    throw err;
  }
}

/** Limits as Claude Code lists them, including the per-model weekly ones. */
export function parseClaudeUsage(rateLimits: unknown): Pick<Section, "meters" | "notes"> {
  const root = obj(rateLimits) ?? {};
  const meters: Meter[] = [];
  const notes: string[] = [];
  for (const raw of Array.isArray(root.limits) ? root.limits : []) {
    const limit = obj(raw) ?? {};
    const percent = num(limit.percent);
    if (percent === undefined) continue;
    const kind = str(limit.kind) ?? "limit";
    const model = str(obj(obj(limit.scope)?.model)?.display_name);
    const meter: Meter = {
      label: [CLAUDE_LIMITS[kind] ?? humanize(kind), model].filter(Boolean).join(" · "),
      used: percent,
      text: `${100 - Math.round(percent)}% left`,
    };
    const reset = toEpochMs(limit.resets_at);
    if (reset !== undefined) meter.resetsAt = reset;
    meters.push(meter);
  }
  if (meters.length === 0) notes.push("Claude Code returned no limits");

  const spend = obj(root.spend);
  const spent = obj(spend?.used);
  const amount = num(spent?.amount_minor);
  if (spend?.enabled === true && amount !== undefined) {
    const digits = num(spent?.exponent) ?? 2;
    notes.push(`extra usage: ${(amount / 10 ** digits).toFixed(digits)} ${str(spent?.currency) ?? ""}`.trimEnd());
  }
  return { meters, notes };
}

async function claudeSection(auth: Obj, env: UsageEnv): Promise<Section | undefined> {
  const usage = obj(await (env.claudeUsage ?? defaultClaudeUsage)(env.signal));
  if (usage?.rate_limits_available === true) {
    const plan = str(usage.subscription_type);
    const section = emptySection("Claude", ["Claude Code login", plan].filter(Boolean).join(" · "));
    if (obj(usage.rate_limits)) Object.assign(section, parseClaudeUsage(usage.rate_limits));
    else section.error = "Claude Code could not fetch the plan limits; try again shortly";
    return section;
  }
  // No CLI, or it has no subscription login. Only worth a mention if pi itself uses Claude.
  if (auth.type === "api_key") {
    return { ...emptySection("Claude", "API key"), notes: ["billed per token; no plan limits to show"] };
  }
  if (auth.type === "oauth") {
    return { ...emptySection("Claude", "pi sign-in"), error: "limits are read through Claude Code; run `claude`, then `/login`" };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Collection

async function readAuth(path: string): Promise<Obj> {
  try {
    return obj(JSON.parse(await readFile(path, "utf8"))) ?? {};
  } catch {
    return {};
  }
}

interface Source {
  title: string;
  read: (credential: Obj, env: UsageEnv) => Promise<Section | undefined>;
}

/** Adapters by auth.json provider id. */
const SOURCES: Record<string, Source> = {
  "github-copilot": { title: "GitHub Copilot", read: copilotSection },
  "opencode-go": { title: "OpenCode Go", read: openCodeGoSection },
  anthropic: { title: "Claude", read: claudeSection },
};

/** Everything `/usage` can show, for the credentials found on this machine. */
export async function collectUsage(env: UsageEnv): Promise<Snapshot> {
  const auth = await readAuth(env.authPath);
  const now = env.now ?? Date.now();
  const scoped: UsageEnv = { ...env, now };

  const sections = await Promise.all(
    Object.entries(SOURCES)
      // Claude can also come from the Claude Code CLI's login, so it is always evaluated.
      .filter(([provider]) => auth[provider] || provider === "anthropic")
      .map(async ([provider, source]) => {
        try {
          return await source.read(obj(auth[provider]) ?? {}, scoped);
        } catch (err) {
          const section = emptySection(source.title);
          section.error = env.signal?.aborted ? "cancelled" : err instanceof Error ? err.message : String(err);
          return section;
        }
      }),
  );

  const others = Object.keys(auth)
    .filter((provider) => !(provider in SOURCES))
    .map((provider) => (provider === "opencode" ? "opencode (Zen is pay-as-you-go)" : provider));

  return { at: now, sections: sections.filter((s): s is Section => s !== undefined), others };
}

// ---------------------------------------------------------------------------
// Rendering

function toneFor(used: number | undefined): Tone {
  if (used === undefined) return "body";
  if (used >= 90) return "bad";
  if (used >= 70) return "warn";
  return "body";
}

function meterLine(meter: Meter, now: number, labelWidth: number): Line {
  const plain = `${meter.label.padEnd(labelWidth)} ${bar(meter.used)} ${meter.used === undefined ? "   " : `${String(Math.round(meter.used)).padStart(3)}%`}  ${meter.text}`;
  const segments: Line["segments"] = [{ text: `  ${plain}`, tone: toneFor(meter.used) }];
  if (meter.resetsAt !== undefined) segments.push({ text: `  · ${formatReset(meter.resetsAt, now)}`, tone: "dim" });
  return { segments };
}

function bar(used: number | undefined): string {
  if (used === undefined) return `[${" ".repeat(BAR_WIDTH)}]`;
  const filled = Math.round((Math.max(0, Math.min(100, used)) / 100) * BAR_WIDTH);
  return `[${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)}]`;
}

/** The report as styled lines, ready for the extension to colour with its theme. */
export function renderLines(snapshot: Snapshot): Line[] {
  const lines: Line[] = [];
  const add = (text: string, tone: Tone) => lines.push({ segments: [{ text, tone }] });
  add(`Usage ${clock(snapshot.at)}`, "dim");
  const labelWidth = Math.max(MIN_LABEL_WIDTH, ...snapshot.sections.flatMap((s) => s.meters.map((m) => m.label.length)));

  for (const section of snapshot.sections) {
    lines.push({ segments: [] });
    const header: Line["segments"] = [{ text: section.title, tone: "title" }];
    if (section.note) header.push({ text: ` · ${section.note}`, tone: "dim" });
    lines.push({ segments: header });
    if (section.error) {
      add(`  ✗ ${section.error}`, "bad");
    }
    for (const meter of section.meters) lines.push(meterLine(meter, snapshot.at, labelWidth));
    for (const note of section.notes) add(`  ${note}`, "info");
  }

  if (snapshot.others.length > 0) {
    lines.push({ segments: [] });
    add(`No plan usage to show: ${snapshot.others.join(", ")}`, "dim");
  }
  return lines;
}
