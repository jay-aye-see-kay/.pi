/**
 * AWS access for codemode scripts through imds-broker (https://github.com/jamestelfer/imds-broker).
 *
 * Two codemode-only tools:
 *   aws_profiles()                          → profiles approved by `imds-broker profiles`
 *   aws_bash({ profile, command, region? }) → run `command` in the sandboxed bash tool with
 *                                             credentials from a local IMDS server for `profile`
 *
 * `imds-broker`'s profile filter is the source of truth for approved profiles. Because
 * `imds-broker serve` doesn't apply the filter itself, `aws_bash` validates the profile name
 * against `imds-broker profiles` before starting a server.
 *
 * One `imds-broker serve` process per profile, bound to 127.0.0.1, started lazily on first use,
 * reused for the session, and stopped on `session_shutdown`.
 *
 * Security model: the sandbox blocks Keychain and long-lived AWS credentials, approved profiles
 * are IAM read-only, and credentials stay out of bash command strings and tool results.
 *
 * Does nothing when `imds-broker` is not on PATH.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, join } from "node:path";
import { Type } from "typebox";

const BIN = "imds-broker";
const DEFAULT_REGION = "us-west-2";
const DEFAULT_TIMEOUT_S = 60;
const READY_TIMEOUT_MS = 30_000;
const READY_LINE = /msg="IMDS server listening" url=(\S+)/;

// Clear credential sources SDKs try before IMDS so the broker's credentials are always used.
const CREDENTIAL_ENV_PRELUDE = [
	"unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN",
	"unset AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_AUTHORIZATION_TOKEN AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
	"unset AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME AWS_EC2_METADATA_DISABLED",
	"export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null",
].join("\n");

type Json = NonNullable<AgentToolResult<unknown>["structuredContent"]>;
const toJson = (v: unknown): Json => JSON.parse(JSON.stringify(v));
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

interface Profile {
	name: string;
	account_id?: string;
	region?: string;
}

interface Server {
	child: ChildProcess;
	url: Promise<string>;
}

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

export default function (pi: ExtensionAPI) {
	if (!installed()) return;

	const servers = new Map<string, Server>();
	let profilesCache: Profile[] | undefined;

	async function resolveProfile(name: string, signal?: AbortSignal): Promise<Profile> {
		let found = profilesCache?.find((p) => p.name === name);
		if (!found) {
			profilesCache = await listProfiles(signal);
			found = profilesCache.find((p) => p.name === name);
		}
		if (!found) {
			const approved = (profilesCache ?? []).map((p) => p.name).join(", ");
			throw new Error(`Profile "${name}" is not approved by imds-broker. Approved: ${approved}`);
		}
		return found;
	}

	function startServer(profile: string): Server {
		const args = ["--log-level", "info", "serve", "--profile", profile, "--bind", "127.0.0.1"];
		const child = spawn(BIN, args, { stdio: ["ignore", "ignore", "pipe"] });
		const stderr: string[] = [];
		const tail = () => stderr.filter((l) => l.trim()).slice(-10).join("\n");
		const drop = () => {
			if (servers.get(profile)?.child === child) servers.delete(profile);
		};

		const url = new Promise<string>((resolve, reject) => {
			let settled = false;
			const timer = setTimeout(() => {
				settled = true;
				drop();
				child.kill("SIGTERM");
				reject(new Error(`imds-broker serve for ${profile} did not start within ${READY_TIMEOUT_MS / 1000}s.\n${tail()}`));
			}, READY_TIMEOUT_MS);

			let buf = "";
			child.stderr!.setEncoding("utf8");
			child.stderr!.on("data", (chunk: string) => {
				buf += chunk;
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				for (const raw of lines) {
					const line = stripAnsi(raw);
					stderr.push(line);
					if (stderr.length > 30) stderr.shift();
					if (!settled) {
						const match = READY_LINE.exec(line);
						if (match) {
							settled = true;
							clearTimeout(timer);
							resolve(match[1]);
						}
					}
				}
			});

			child.on("exit", (code, sig) => {
				drop();
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					reject(new Error(`imds-broker serve for ${profile} exited (${sig ?? `code ${code}`}).\n${tail()}`));
				}
			});

			child.on("error", (err) => {
				drop();
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					reject(err);
				}
			});
		});

		const server = { child, url };
		servers.set(profile, server);
		return server;
	}

	function getServerUrl(profile: string): Promise<string> {
		return (servers.get(profile) ?? startServer(profile)).url;
	}

	pi.on("session_shutdown", () => {
		for (const { child } of servers.values()) child.kill("SIGTERM");
		servers.clear();
	});

	const namespace = {
		name: "aws",
		description:
			"AWS access (AWS CLI, SDKs, DuckDB S3) with the read-only profiles imds-broker approves. " +
			"Plain bash has no AWS credentials: use aws_bash for anything that calls AWS.",
		instructions: [
			`AWS_REGION and AWS_DEFAULT_REGION default to ${DEFAULT_REGION}; pass region to override.`,
			`timeout defaults to ${DEFAULT_TIMEOUT_S}s; raise it for long queries.`,
			"The server for a profile starts on first use and is reused for the session; nothing needs stopping.",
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
		description: "List the AWS profiles imds-broker approves, with their account IDs.",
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
			profile: Type.String({ description: "Profile name, from aws_profiles()" }),
			command: Type.String({ description: "Bash command, e.g. `aws sts get-caller-identity`" }),
			region: Type.Optional(Type.String({ description: `AWS region (default ${DEFAULT_REGION})` })),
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
			region: Type.String(),
		}),
		async execute(_id, params, signal, onUpdate, ctx) {
			if (!ctx.tools.some((t) => t.name === "bash")) {
				throw new Error("aws_bash runs commands through the bash tool, which is not active in this session.");
			}
			const profile = await resolveProfile(params.profile, signal);
			const url = await getServerUrl(profile.name);
			const region = params.region ?? profile.region ?? DEFAULT_REGION;

			const env = [
				CREDENTIAL_ENV_PRELUDE,
				`export AWS_EC2_METADATA_SERVICE_ENDPOINT=${shellQuote(url)}`,
				`export AWS_REGION=${shellQuote(region)} AWS_DEFAULT_REGION=${shellQuote(region)}`,
			].join("\n");

			const outcome = await ctx.executeTool(
				"bash",
				{ command: `${env}\n${params.command}`, timeout: params.timeout ?? DEFAULT_TIMEOUT_S },
				{ signal, onUpdate },
			);
			const bash = outcome.result.structuredContent as Record<string, unknown> | undefined;
			if (!bash) {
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
