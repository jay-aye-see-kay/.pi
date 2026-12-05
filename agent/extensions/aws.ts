/**
 * AWS access for codemode scripts through imds-broker (https://github.com/jamestelfer/imds-broker).
 *
 * Two codemode-only tools:
 *   aws_profiles()                          → the profiles `imds-broker profiles` approves
 *   aws_bash({ profile, command, region? }) → run `command` in the (sandboxed) bash tool with
 *                                             credentials for `profile` from a local IMDS server
 *
 * Which profiles are approved is the broker's decision (its profile filter); this extension holds
 * no list of its own. `imds-broker serve` doesn't apply the filter, so `aws_bash` refuses any profile
 * that `imds-broker profiles` doesn't return before starting a server.
 *
 * One `serve` process per profile and region, started on first use, reused, and stopped when the
 * session shuts down, when pi exits, or (through the stdin pipe of its wrapper) when pi is killed.
 *
 * The extension doesn't put credentials, the server URL or its port in tool results, but it can't
 * keep them from the model: commands in `aws_bash` can read the endpoint from the environment and
 * fetch credentials from it, and while a server runs, any local process (plain `bash` included)
 * can find it on 127.0.0.1 and use it unauthenticated. The profiles are read-only, and the
 * instructions ask the model not to print credentials, but that is a request, not a control.
 *
 * Login: profiles whose credential_process is Granted's (`granted credential-process`) are logged in
 * automatically. Before starting a server, and before every command, the extension runs
 * `granted credential-process --profile <p> --auto-login` itself (in pi's process, outside the
 * sandbox). That's a keychain read when the SSO session is valid; when it has expired, Granted opens
 * the browser for SSO and waits for the user. The serve process can't do this: its credential_process
 * has no --auto-login, and it only refreshes lazily inside an IMDS request, which the AWS CLI gives
 * up on after ~1s. The preflight also refreshes Granted's cached role credentials when they're within
 * --window of expiring, so the server's next refresh finds fresh ones. Preflights run one at a time,
 * so several profiles sharing one expired SSO session open one browser login, not several.
 *
 * Does nothing when `imds-broker` is not on PATH.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { Type } from "typebox";

const BIN = "imds-broker";
const READY_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_S = 60;
const READY_LINE = /msg="IMDS server listening" url=(\S+)/;
// Long enough for a browser SSO login; a valid session returns in well under a second.
const LOGIN_TIMEOUT_MS = 5 * 60_000;
// Granted refreshes cached role credentials expiring within this window, so commands up to about
// this long don't hit a refresh mid-command.
const GRANTED_WINDOW = "20m";
const NEEDS_LOGIN = /granted sso login|please login|token.*expired|InvalidGrant|UnauthorizedException/i;

type Json = NonNullable<AgentToolResult<unknown>["structuredContent"]>;
// structuredContent as plain JSON, without undefined fields.
const toJson = (v: unknown): Json => JSON.parse(JSON.stringify(v));

interface Profile {
	name: string;
	account_id?: string;
	region?: string;
}

interface Server {
	key: string;
	profile: Profile;
	child: ChildProcess;
	url?: string;
	region?: string;
	ready: Promise<Server>;
	stderr: string[];
	exited: boolean;
}

// Children survive extension reloads in this set, so the exit hook (installed once per process)
// can always reach them.
const g = globalThis as { __piAwsChildren?: Set<ChildProcess>; __piAwsExitHook?: boolean };
const children = (g.__piAwsChildren ??= new Set());
if (!g.__piAwsExitHook) {
	g.__piAwsExitHook = true;
	process.on("exit", () => {
		for (const c of children) killTree(c, "SIGTERM");
	});
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
	try {
		child.stdin?.destroy(); // the wrapper stops serve when its stdin closes
		child.kill(signal);
	} catch {
		// already gone
	}
}

// A PATH lookup, so loading the extension doesn't spawn a process.
function installed(): boolean {
	return (process.env.PATH ?? "").split(delimiter).some((dir) => {
		if (!dir) return false;
		try {
			accessSync(join(dir, BIN), fsConstants.X_OK);
			return true;
		} catch {
			return false;
		}
	});
}

// Credential sources the SDKs try before IMDS. Unset or emptied so the broker's credentials
// are always the ones used, even if ~/.aws/config gains a [default] profile.
const CREDENTIAL_ENV_PRELUDE = [
	"unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN",
	"unset AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_AUTHORIZATION_TOKEN AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
	"unset AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME AWS_EC2_METADATA_DISABLED",
	"export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null",
].join("\n");

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;]*m/g, "");
}

// The profile's credential_process from the AWS config, read from pi's process (outside the sandbox).
function credentialProcess(profile: string): string | undefined {
	let text: string;
	try {
		text = readFileSync(process.env.AWS_CONFIG_FILE || join(homedir(), ".aws", "config"), "utf8");
	} catch {
		return undefined;
	}
	let inSection = false;
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		const header = /^\[(?:profile\s+)?(.+?)\s*\]$/.exec(line);
		if (header) {
			inSection = header[1] === profile;
			continue;
		}
		if (!inSection) continue;
		const kv = /^credential_process\s*=\s*(.+)$/.exec(line);
		if (kv) return kv[1].trim();
	}
	return undefined;
}

const usesGranted = (profile: string) => /(^|[/\s])granted\s+credential-process\b/.test(credentialProcess(profile) ?? "");

function listProfiles(signal?: AbortSignal): Promise<Profile[]> {
	return new Promise((resolve, reject) => {
		execFile(BIN, ["profiles"], { signal, timeout: 15_000 }, (err, stdout, stderr) => {
			if (err) return reject(new Error(`imds-broker profiles failed: ${stripAnsi(stderr || err.message).trim()}`));
			try {
				resolve(JSON.parse(stdout) as Profile[]);
			} catch (e) {
				reject(new Error(`imds-broker profiles returned invalid JSON: ${e}`));
			}
		});
	});
}

// The region the server serves, read from the server itself so it matches what the AWS CLI sees.
async function imdsRegion(url: string): Promise<string | undefined> {
	try {
		const token = await fetch(`${url}/latest/api/token`, {
			method: "PUT",
			headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" },
		}).then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))));
		const r = await fetch(`${url}/latest/meta-data/placement/region`, { headers: { "X-aws-ec2-metadata-token": token } });
		return r.ok ? (await r.text()).trim() || undefined : undefined;
	} catch {
		return undefined;
	}
}

function shellQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

// Runs serve in the background and stops it when stdin closes (pi exited or was killed) or when
// the wrapper gets a signal. serve's own stderr passes through. Background jobs of a
// non-interactive sh read /dev/null, so the watchdog reads the real stdin through fd 3.
const WRAPPER = `
exec 3<&0
"$0" "$@" &
c=$!
trap 'kill $c 2>/dev/null; exit 0' INT TERM HUP
{ cat <&3 >/dev/null; kill $c 2>/dev/null; } &
wait $c
`;

export default function (pi: ExtensionAPI) {
	if (!installed()) return;

	const servers = new Map<string, Server>();
	let profilesCache: Profile[] | undefined;

	type Notify = (msg: string, level?: "info" | "warning" | "error") => void;

	// One preflight at a time (see the header comment).
	let loginQueue: Promise<unknown> = Promise.resolve();
	function ensureLogin(profile: Profile, signal: AbortSignal | undefined, notify: Notify): Promise<void> {
		if (!usesGranted(profile.name)) return Promise.resolve();
		const run = loginQueue.then(() => grantedPreflight(profile, signal, notify));
		loginQueue = run.catch(() => {});
		return run;
	}

	function grantedPreflight(profile: Profile, signal: AbortSignal | undefined, notify: Notify): Promise<void> {
		return new Promise((resolve, reject) => {
			if (signal?.aborted) return reject(new Error("aborted"));
			const args = ["credential-process", "--profile", profile.name, "--window", GRANTED_WINDOW, "--auto-login"];
			// stdout carries the credentials: never read it.
			const child = spawn("granted", args, { stdio: ["ignore", "ignore", "pipe"] });
			let stderr = "";
			let told = false;
			// A valid session answers fast; if it hasn't, Granted is waiting on a browser login.
			const slow = setTimeout(() => {
				told = true;
				notify(`AWS SSO login needed for ${profile.name}: finish it in the browser window Granted opened.`, "warning");
			}, 3_000);
			const timer = setTimeout(() => child.kill("SIGTERM"), LOGIN_TIMEOUT_MS);
			const onAbort = () => child.kill("SIGTERM");
			signal?.addEventListener("abort", onAbort, { once: true });
			child.stderr!.setEncoding("utf8");
			child.stderr!.on("data", (c: string) => {
				stderr = (stderr + c).slice(-4000);
			});
			const done = (err?: Error) => {
				clearTimeout(slow);
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				if (err) return reject(err);
				if (told) notify(`AWS SSO login for ${profile.name} done.`, "info");
				resolve();
			};
			child.on("error", (e) => done(new Error(`granted credential-process for ${profile.name} failed to start: ${e.message}`)));
			child.on("exit", (code, sig) => {
				if (code === 0) return done();
				const why = signal?.aborted ? "aborted" : sig ? `killed (${sig}), login not finished within ${LOGIN_TIMEOUT_MS / 60_000} min` : `exit ${code}`;
				done(new Error(`AWS login for ${profile.name} failed (${why}).\n${stripAnsi(stderr).trim().split("\n").slice(-8).join("\n")}`));
			});
		});
	}

	async function resolveProfile(ref: string, signal?: AbortSignal): Promise<Profile> {
		const find = (list: Profile[]) => {
			const byName = list.find((p) => p.name === ref);
			if (byName) return byName;
			const byAccount = list.filter((p) => p.account_id === ref);
			if (byAccount.length > 1) {
				throw new Error(`Account ${ref} has several approved profiles; use one of: ${byAccount.map((p) => p.name).join(", ")}`);
			}
			return byAccount[0];
		};
		// Refresh once on a miss, in case the broker config or AWS config changed.
		let found = profilesCache && find(profilesCache);
		if (!found) {
			profilesCache = await listProfiles(signal);
			found = find(profilesCache);
		}
		if (!found) {
			throw new Error(
				`Profile "${ref}" is not approved by imds-broker. Approved: ${(profilesCache ?? []).map((p) => `${p.name} (${p.account_id ?? "?"})`).join(", ")}`,
			);
		}
		return found;
	}

	function start(profile: Profile, region: string | undefined): Server {
		const key = `${profile.name}:${region ?? ""}`;
		const args = ["--log-level", "info", "serve", "--profile", profile.name, "--bind", "127.0.0.1"];
		if (region) args.push("--region", region);

		const child = spawn("/bin/sh", ["-c", WRAPPER, BIN, ...args], { stdio: ["pipe", "ignore", "pipe"] });
		children.add(child);

		const server: Server = { key, profile, child, stderr: [], exited: false, ready: undefined as never };
		server.ready = new Promise<Server>((resolve, reject) => {
			const timer = setTimeout(() => {
				reject(new Error(`imds-broker serve for ${profile.name} did not start within ${READY_TIMEOUT_MS / 1000}s.\n${tail(server)}`));
				killTree(child, "SIGTERM");
			}, READY_TIMEOUT_MS);

			let buf = "";
			child.stderr!.setEncoding("utf8");
			child.stderr!.on("data", (chunk: string) => {
				buf += chunk;
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				for (const raw of lines) {
					const line = stripAnsi(raw);
					server.stderr.push(line);
					if (server.stderr.length > 50) server.stderr.shift();
					const m = !server.url && READY_LINE.exec(line);
					if (m) {
						server.url = m[1];
						clearTimeout(timer);
						imdsRegion(m[1]).then((r) => {
							server.region = r ?? region;
							resolve(server);
						});
					}
				}
			});
			child.on("exit", (code, sig) => {
				server.exited = true;
				children.delete(child);
				child.stdin?.destroy(); // lets the watchdog exit
				if (servers.get(key) === server) servers.delete(key);
				clearTimeout(timer);
				reject(new Error(`imds-broker serve for ${profile.name} exited (${sig ?? `code ${code}`}).\n${tail(server)}`));
			});
			// Spawn failures emit "error" without "exit": clean up here too.
			child.on("error", (e) => {
				server.exited = true;
				children.delete(child);
				if (servers.get(key) === server) servers.delete(key);
				clearTimeout(timer);
				reject(e);
			});
		});
		server.ready.catch(() => servers.get(key) === server && servers.delete(key));
		servers.set(key, server);
		return server;
	}

	function tail(server: Server): string {
		return server.stderr.filter((l) => l.trim()).slice(-10).join("\n");
	}

	// session(), with one retry after a login if the server failed for want of one (e.g. the SSO
	// session expired between the preflight and serve's own startup check).
	async function sessionWithLogin(profile: Profile, region: string | undefined, signal: AbortSignal | undefined, notify: Notify): Promise<Server> {
		await ensureLogin(profile, signal, notify);
		try {
			return await session(profile, region);
		} catch (e) {
			if (!usesGranted(profile.name) || !NEEDS_LOGIN.test(String(e))) throw e;
			await ensureLogin(profile, signal, notify);
			return session(profile, region);
		}
	}

	async function session(profile: Profile, region: string | undefined): Promise<Server> {
		// Asking for the profile's own region is the same as asking for no region.
		if (region && region === profile.region) region = undefined;
		const existing = servers.get(`${profile.name}:${region ?? ""}`);
		if (existing && !existing.exited) return existing.ready;
		// A running server for this profile that already serves the region (e.g. the broker's
		// default region, when the profile sets none) is reused too.
		if (region) {
			for (const s of servers.values()) {
				if (s.profile.name === profile.name && s.region === region && !s.exited) return s.ready;
			}
		}
		return start(profile, region).ready;
	}

	async function stopAll(): Promise<void> {
		const all = [...servers.values()];
		servers.clear();
		await Promise.all(
			all.map(
				(s) =>
					new Promise<void>((resolve) => {
						if (s.exited) return resolve();
						const force = setTimeout(() => killTree(s.child, "SIGKILL"), 2_000);
						s.child.once("exit", () => {
							clearTimeout(force);
							resolve();
						});
						killTree(s.child, "SIGTERM");
					}),
			),
		);
	}

	pi.on("session_shutdown", async () => {
		await stopAll();
	});

	const namespace = {
		name: "aws",
		// Listed in the codemode tool's description; instructions are only read through describeNamespace().
		description:
			"AWS access (AWS CLI, SDKs, DuckDB S3) with the read-only profiles imds-broker approves. " +
			"Plain bash has no AWS credentials: use aws_bash for anything that calls AWS.",
		instructions: [
			"AWS_REGION and AWS_DEFAULT_REGION are set; pass region to use another one.",
			`timeout defaults to ${DEFAULT_TIMEOUT_S}s; raise it for long queries.`,
			"The server for a profile starts on first use (a second or two) and is reused; nothing needs stopping.",
			"Prefer one call that does more (CloudWatch Logs Insights over many log groups, `--output json` and parse it) over many small calls.",
		].join("\n"),
	};

	const profileSchema = Type.Object({
		name: Type.String(),
		account_id: Type.Optional(Type.String()),
		region: Type.Optional(Type.String()),
	});

	pi.registerTool({
		name: "aws_profiles",
		label: "aws profiles",
		description:
			"List the AWS profiles imds-broker approves, with their account IDs. " +
			"aws_bash takes either a profile name or an account ID, so call this only to find or check one.",
		exposure: "codemode",
		namespace,
		annotations: { readOnlyHint: true, openWorldHint: false },
		parameters: Type.Object({}),
		outputSchema: Type.Object({ profiles: Type.Array(profileSchema) }),
		async execute(_id, _params, signal) {
			profilesCache = await listProfiles(signal);
			const out = { profiles: profilesCache };
			return {
				content: [{ type: "text", text: JSON.stringify(out.profiles, null, 2) }],
				structuredContent: toJson(out),
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: "aws_bash",
		label: "aws bash",
		description:
			"Run a bash command (sandboxed, like the bash tool) with AWS credentials for an approved profile. " +
			"Plain bash has no AWS credentials, so use this for anything that calls AWS: the AWS CLI, SDKs and scripts, " +
			"and DuckDB S3 reads with CREATE SECRET (TYPE s3, PROVIDER credential_chain). " +
			"Never print credentials (no `aws configure export-credentials`, no `env`). " +
			"The result is the bash tool's result plus the profile, account and region the command ran against.",
		exposure: "codemode",
		namespace,
		parameters: Type.Object({
			profile: Type.String({ description: "Profile name or account ID, from aws_profiles()" }),
			command: Type.String({ description: "Bash command, e.g. `aws sts get-caller-identity`" }),
			region: Type.Optional(Type.String({ description: "AWS region; defaults to the profile's or broker's default" })),
			timeout: Type.Optional(Type.Number({ description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_S})` })),
		}),
		outputSchema: Type.Object({
			output: Type.String(),
			truncated: Type.Boolean(),
			full_output_path: Type.Optional(Type.String()),
			full_output_error: Type.Optional(Type.String()),
			exit_code: Type.Number(),
			wall_time_seconds: Type.Number(),
			profile: Type.String(),
			account_id: Type.Optional(Type.String()),
			region: Type.Optional(Type.String()),
		}),
		async execute(_id, params, signal, onUpdate, ctx) {
			if (!ctx.tools.some((t) => t.name === "bash")) {
				throw new Error("aws_bash runs commands through the bash tool, which is not active in this session.");
			}
			const profile = await resolveProfile(params.profile, signal);
			const notify: Notify = (msg, level = "info") => {
				if (ctx.hasUI) ctx.ui.notify(msg, level);
				onUpdate?.({ content: [{ type: "text", text: msg }], details: undefined });
			};
			const server = await sessionWithLogin(profile, params.region, signal, notify);
			const region = server.region ?? params.region;

			const env = [
				CREDENTIAL_ENV_PRELUDE,
				`export AWS_EC2_METADATA_SERVICE_ENDPOINT=${shellQuote(server.url!)}`,
				...(region ? [`export AWS_REGION=${shellQuote(region)} AWS_DEFAULT_REGION=${shellQuote(region)}`] : []),
			].join("\n");

			const outcome = await ctx.executeTool(
				"bash",
				{ command: `${env}\n${params.command}`, timeout: params.timeout ?? DEFAULT_TIMEOUT_S },
				{ signal, onUpdate },
			);
			const bash = outcome.result.structuredContent as Record<string, unknown> | undefined;
			if (!bash) {
				// Timed out, aborted or blocked: no structured result to pass on.
				const text = outcome.result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
				throw new Error(text || "bash failed");
			}
			const out = { ...bash, profile: profile.name, account_id: profile.account_id, region };
			return {
				content: outcome.result.content,
				structuredContent: toJson(out),
				details: undefined,
				...(outcome.isError ? { isError: true } : {}),
			};
		},
	});
}
