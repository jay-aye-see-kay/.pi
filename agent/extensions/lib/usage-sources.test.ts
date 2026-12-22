import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// Expected clock times below are Melbourne local time.
process.env.TZ = "Australia/Melbourne";

// Resolve extensionless imports the way the pi runtime does.
await import(new URL("./test-pi.ts", import.meta.url).href);
const {
  collectUsage,
  copilotUsageUrl,
  formatReset,
  parseClaudeUsage,
  parseCopilotUsage,
  parseOpenCodeGoUsage,
  readClaudeResponse,
  renderLines,
} = (await import("./usage-sources")) as typeof import("./usage-sources");
type UsageEnv = import("./usage-sources").UsageEnv;

// Shapes captured from the live endpoints, with identifying values changed.
const COPILOT_USER = {
  login: "octocat",
  copilot_plan: "business",
  access_type_sku: "copilot_for_business_seat_quota",
  organization_login_list: ["acme"],
  quota_reset_date: "2027-01-01",
  quota_reset_date_utc: "2027-01-01T00:00:00.000Z",
  quota_snapshots: {
    chat: { unlimited: true, entitlement: 0, remaining: 0, percent_remaining: 100 },
    completions: { unlimited: true, entitlement: 0, remaining: 0, percent_remaining: 100 },
    premium_interactions: {
      unlimited: false,
      entitlement: 100000,
      remaining: 33635,
      credits_used: 66364,
      percent_remaining: 33.6,
      overage_permitted: true,
      overage_count: 12,
    },
  },
};

const OPENCODE_GO = {
  usage: {
    rolling: { status: "ok", percent: 9, resetsAt: "2026-12-22T14:31:43.000Z" },
    weekly: { status: "ok", percent: 3, resetsAt: "2026-12-28T00:00:00.000Z" },
    monthly: { status: "limited", percent: 98, resetsAt: "2027-01-08T11:35:40.000Z" },
  },
};

const CLAUDE_USAGE = {
  subscription_type: "pro",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 7, resets_at: "2026-12-22T13:00:00+00:00" },
    limits: [
      { kind: "session", percent: 7, resets_at: "2026-12-22T13:00:00+00:00", scope: null },
      { kind: "weekly_all", percent: 4, resets_at: "2026-12-28T05:00:00+00:00", scope: null },
      { kind: "weekly_scoped", percent: 0, resets_at: null, scope: { model: { display_name: "Fable", id: null }, surface: null } },
    ],
    spend: { used: { amount_minor: 0, currency: "USD", exponent: 2 }, enabled: false },
  },
};

const NOW = Date.parse("2026-12-22T04:00:00.000Z"); // 3pm in Melbourne (UTC+11)

const dir = mkdtempSync(join(tmpdir(), "usage-test-"));
after(() => rmSync(dir, { recursive: true }));

function writeAuth(entries: Record<string, unknown>): string {
  const authPath = join(dir, "auth.json");
  writeFileSync(authPath, JSON.stringify(entries));
  return authPath;
}

function fakeFetch(routes: Record<string, unknown | (() => Response)>): {
  fetch: typeof fetch;
  calls: { url: string; headers: Record<string, string> }[];
} {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const route = routes[url];
    if (route === undefined) throw new Error(`unexpected request to ${url}`);
    return typeof route === "function" ? route() : new Response(JSON.stringify(route), { status: 200 });
  }) as typeof fetch;
  return { fetch: f, calls };
}

function env(authPath: string, overrides: Partial<UsageEnv> = {}): UsageEnv {
  return { authPath, now: NOW, apiKey: async () => "oc_secret", claudeUsage: async () => undefined, ...overrides };
}

test("copilot: metered quotas become meters, unlimited ones a note", () => {
  const parsed = parseCopilotUsage(COPILOT_USER);
  assert.equal(parsed.note, "business · acme · octocat");
  assert.deepEqual(parsed.meters, [
    { label: "premium interactions", used: 66.4, text: "66,364 / 100,000 used (+12 overage)" },
  ]);
  assert.deepEqual(parsed.notes, ["chat, completions: unlimited"]);
});

test("copilot: enterprise seats use their own API host", () => {
  assert.equal(copilotUsageUrl({}), "https://api.github.com/copilot_internal/user");
  assert.equal(
    copilotUsageUrl({ enterpriseUrl: "https://company.ghe.com/" }),
    "https://api.company.ghe.com/copilot_internal/user",
  );
});

test("opencode go: each window is a meter keyed to its reset time", () => {
  const meters = parseOpenCodeGoUsage(OPENCODE_GO);
  assert.deepEqual(
    meters.map((m) => [m.label, m.used, m.text]),
    [
      ["rolling", 9, "91% left"],
      ["weekly", 3, "97% left"],
      ["monthly", 98, "2% left · limited"],
    ],
  );
  assert.equal(meters[0].resetsAt, Date.parse("2026-12-22T14:31:43.000Z"));
  assert.deepEqual(parseOpenCodeGoUsage({ error: "nope" }), []);
});

test("claude: each limit is a meter, per-model ones named", () => {
  const parsed = parseClaudeUsage(CLAUDE_USAGE.rate_limits);
  assert.deepEqual(
    parsed.meters.map((m) => [m.label, m.used, m.text, m.resetsAt]),
    [
      ["session (5h)", 7, "93% left", Date.parse("2026-12-22T13:00:00Z")],
      ["7-day", 4, "96% left", Date.parse("2026-12-28T05:00:00Z")],
      ["7-day · Fable", 0, "100% left", undefined],
    ],
  );
  assert.deepEqual(parsed.notes, []);
});

test("claude: unknown limits are kept, extra usage is noted when enabled, and an unfamiliar shape is not a crash", () => {
  const parsed = parseClaudeUsage({
    limits: [{ kind: "monthly_thing", percent: 50 }, { kind: "no_percent" }, null],
    spend: { enabled: true, used: { amount_minor: 1250, currency: "USD", exponent: 2 } },
  });
  assert.deepEqual(parsed.meters, [{ label: "monthly thing", used: 50, text: "50% left" }]);
  assert.deepEqual(parsed.notes, ["extra usage: 12.50 USD"]);
  assert.deepEqual(parseClaudeUsage({ limits: "?" }), { meters: [], notes: ["Claude Code returned no limits"] });
});

test("claude: the control response is picked out of the CLI's stream", () => {
  const ok = JSON.stringify({ type: "control_response", response: { subtype: "success", response: CLAUDE_USAGE } });
  assert.deepEqual(readClaudeResponse(`not json\n{"type":"system"}\n${ok}\n`), CLAUDE_USAGE);
  const refused = JSON.stringify({ type: "control_response", response: { subtype: "error", error: "Unsupported" } });
  assert.throws(() => readClaudeResponse(refused), /refused the usage request: Unsupported/);
  assert.throws(() => readClaudeResponse(""), /did not answer/);
});

test("reset text: time of day for short windows, weekday and date for long ones", () => {
  const date = new Date(2026, 11, 22, 12, 0).getTime(); // local noon
  assert.match(formatReset(date + 2 * 3_600_000 + 13 * 60_000, date), /^resets 14:13 \(in 2h 13m\)$/);
  assert.match(formatReset(date + 45 * 60_000, date), /^resets 12:45 \(in 45m\)$/);
  assert.match(formatReset(date + 5 * 86_400_000 + 13 * 3_600_000, date), /^resets Mon 28 Dec \(in 5d 13h\)$/);
  // Minutes never round up to "60m".
  assert.match(formatReset(date + 2 * 3_600_000 + 59 * 60_000 + 40_000, date), /\(in 3h 0m\)$/);
  assert.match(formatReset(date + 59 * 60_000 + 40_000, date), /\(in 1h 0m\)$/);
  // A short window that crosses midnight says so.
  assert.match(formatReset(date + 13 * 3_600_000 + 31 * 60_000, date), /^resets tomorrow 01:31 \(in 13h 31m\)$/);
  assert.match(formatReset(date - 1, date), /^resets .+ \(now\)$/);
});

test("collect: every signed-in source in parallel, with a plain API key noted as such", async () => {
  const authPath = writeAuth({
    "github-copilot": { type: "oauth", refresh: "ghu_secret", access: "short-lived", expires: 1 },
    "opencode-go": { type: "api_key", key: "oc_secret" },
    llama: { type: "api_key", key: "local" },
    opencode: { type: "api_key", key: "zen" },
  });
  const http = fakeFetch({
    "https://api.github.com/copilot_internal/user": COPILOT_USER,
    "https://opencode.ai/zen/go/v1/usage": OPENCODE_GO,
  });

  const snapshot = await collectUsage(env(authPath, { fetch: http.fetch }));

  assert.equal(snapshot.sections.length, 2);
  const [copilot, go] = snapshot.sections;
  assert.equal(copilot.title, "GitHub Copilot");
  assert.equal(copilot.meters.length, 1);
  assert.equal(copilot.notes.at(-1), "quota resets Fri 1 Jan (in 9d 20h)");
  assert.deepEqual(go.meters.map((m) => m.label), ["rolling", "weekly", "monthly"]);
  assert.deepEqual(snapshot.others, ["llama", "opencode (Zen is pay-as-you-go)"]);

  // The long-lived token is what the usage endpoint accepts.
  assert.equal(http.calls[0].headers.Authorization, "Bearer ghu_secret");
  assert.equal(http.calls[1].headers.Authorization, "Bearer oc_secret");
});

test("collect: a failing source reports its error and does not hide the others", async () => {
  const authPath = writeAuth({
    "github-copilot": { type: "oauth", refresh: "ghu_secret" },
    "opencode-go": { type: "api_key", key: "oc_secret" },
  });
  const http = fakeFetch({
    "https://api.github.com/copilot_internal/user": () => new Response("Bad credentials ghu_secret", { status: 401 }),
    "https://opencode.ai/zen/go/v1/usage": OPENCODE_GO,
  });

  const snapshot = await collectUsage(env(authPath, { fetch: http.fetch }));

  const [copilot, go] = snapshot.sections;
  assert.equal(copilot.meters.length, 0);
  assert.equal(copilot.title, "GitHub Copilot");
  assert.equal(copilot.error, "HTTP 401: Bad credentials …");
  assert.equal(go.error, undefined);
  assert.equal(go.meters.length, 3);
});

test("collect: an API key pi cannot resolve is reported, not sent", async () => {
  const http = fakeFetch({});
  const authPath = writeAuth({ "opencode-go": { type: "api_key", key: "$UNSET" } });
  const apiKey = async (provider: string) => {
    assert.equal(provider, "opencode-go");
    return undefined;
  };
  const snapshot = await collectUsage(env(authPath, { fetch: http.fetch, apiKey }));
  assert.match(snapshot.sections[0].error ?? "", /did not resolve/);
  assert.equal(http.calls.length, 0);
});

test("collect: Claude comes from the Claude Code CLI, else says why when pi uses Claude", async () => {
  const collect = async (auth: Record<string, unknown>, claudeUsage: UsageEnv["claudeUsage"]) =>
    (await collectUsage(env(writeAuth(auth), { claudeUsage }))).sections;
  const loggedOut = async () => ({ subscription_type: null, rate_limits_available: false, rate_limits: null });

  const [viaCli] = await collect({}, async () => CLAUDE_USAGE);
  assert.equal(viaCli.note, "Claude Code login · pro");
  assert.equal(viaCli.meters.length, 3);

  const [unfetched] = await collect({}, async () => ({ ...CLAUDE_USAGE, rate_limits: null }));
  assert.match(unfetched.error ?? "", /could not fetch/);

  const [failed] = await collect({}, async () => {
    throw new Error("`claude` timed out");
  });
  assert.equal(failed.error, "`claude` timed out");

  assert.deepEqual(await collect({}, loggedOut), []);
  assert.deepEqual(await collect({}, async () => undefined), []); // not installed

  const [apiKey] = await collect({ anthropic: { type: "api_key", key: "sk-ant" } }, loggedOut);
  assert.deepEqual(apiKey.notes, ["billed per token; no plan limits to show"]);
  const [piLogin] = await collect({ anthropic: { type: "oauth", access: "pi_token" } }, loggedOut);
  assert.match(piLogin.error ?? "", /run `claude`, then `\/login`/);
});

test("render: bars, colour-by-usage, reset times and the unhandled line", () => {
  const text = (line: { segments: { text: string; tone: string }[] }) => line.segments.map((s) => s.text).join("");
  const tones = (line: { segments: { text: string; tone: string }[] }) => line.segments.map((s) => s.tone);
  const lines = renderLines({
    at: NOW,
    sections: [
      {
        title: "GitHub Copilot",
        note: "business · acme",
        meters: [
          { label: "premium interactions", used: 66.4, text: "66,364 / 100,000 used", resetsAt: NOW + 2 * 3_600_000 },
          { label: "mystery", text: "no percentage" },
        ],
        notes: ["chat: unlimited"],
      },
      { title: "OpenCode Go", meters: [{ label: "monthly", used: 98, text: "98% used" }], notes: [] },
      { title: "Claude", meters: [], notes: [], error: "HTTP 500" },
    ],
    others: ["llama.cpp"],
  });

  assert.equal(text(lines[0]), "Usage 15:00");
  assert.equal(text(lines[2]), "GitHub Copilot · business · acme");
  assert.deepEqual(tones(lines[2]), ["title", "dim"]);
  assert.equal(text(lines[3]), "  premium interactions [█████████████░░░░░░░]  66%  66,364 / 100,000 used  · resets 17:00 (in 2h 0m)");
  assert.deepEqual(tones(lines[3]), ["body", "dim"]);
  assert.equal(text(lines[4]), "  mystery              [                    ]      no percentage");
  assert.equal(text(lines[5]), "  chat: unlimited");
  assert.equal(text(lines[7]), "OpenCode Go");
  assert.equal(tones(lines[8])[0], "bad"); // 98% used
  assert.equal(tones(lines[4])[0], "body"); // no percentage
  assert.equal(text(lines[11]), "  ✗ HTTP 500");
  assert.equal(text(lines[13]), "No plan usage to show: llama.cpp");
});
