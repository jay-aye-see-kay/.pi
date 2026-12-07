/**
 * AWS access for codemode scripts: `aws_bash({ profile, command, region? })` runs `command` in the
 * sandboxed bash tool with credentials served from a local IMDSv2 endpoint for `profile`.
 *
 * Config (`~/.pi/agent/aws.json`, gitignored; keep it in sandbox.json `denyWrite`):
 *   { "region": "us-west-2", "allowedProfiles": ["my-account/ReadOnly"] }
 *
 * The allowlist becomes the `profile` schema (a union of literals) and the tool description, so
 * there is no separate profile-listing call. Edit the file, then `/reload`.
 *
 * Credentials come from Granted (`granted credential-process --auto-login`), which this
 * (unsandboxed) pi process can run because it can reach the Keychain. Each `aws_bash` call:
 *   1. fetches credentials from Granted (so any browser login happens here rather than inside an
 *      SDK's ~1s IMDS timeout);
 *   2. starts an IMDSv2 server on 127.0.0.1:<random> serving those credentials;
 *   3. runs the command through the bash tool with AWS_EC2_METADATA_SERVICE_ENDPOINT set;
 *   4. closes the server.
 *
 * The IMDS design follows imds-broker (https://github.com/jamestelfer/imds-broker), whose token
 * design derives from Ben Kehoe's imds-credential-server.
 *
 * Security model: the sandbox blocks Keychain and long-lived AWS credentials, approved profiles
 * are IAM read-only, and credentials stay out of bash command strings and tool results.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";

const DEFAULT_REGION = "us-west-2";
const DEFAULT_TIMEOUT_S = 60;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const ROLE_NAME = "pi-aws";

// Clear credential sources SDKs try before IMDS so the served credentials are always used.
const CREDENTIAL_ENV_PRELUDE = [
	"unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN",
	"unset AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_AUTHORIZATION_TOKEN AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
	"unset AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME AWS_EC2_METADATA_DISABLED",
	"export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null",
].join("\n");

type Json = NonNullable<AgentToolResult<unknown>["structuredContent"]>;
const toJson = (v: unknown): Json => JSON.parse(JSON.stringify(v));
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

interface Config {
	region?: string;
	allowedProfiles?: string[];
}

interface Credentials {
	AccessKeyId: string;
	SecretAccessKey: string;
	SessionToken?: string;
	Expiration?: string;
}

function loadConfig(): Config {
	try {
		return JSON.parse(readFileSync(join(getAgentDir(), "aws.json"), "utf8")) as Config;
	} catch {
		return {};
	}
}

/** `granted_sso_account_id` per profile from the AWS config file (best effort, for display). */
function accountIds(): Map<string, string> {
	const ids = new Map<string, string>();
	let text: string;
	try {
		text = readFileSync(process.env.AWS_CONFIG_FILE || join(homedir(), ".aws", "config"), "utf8");
	} catch {
		return ids;
	}
	let profile: string | undefined;
	for (const line of text.split("\n")) {
		const section = /^\s*\[(?:profile\s+)?([^\]]+)\]/.exec(line);
		if (section) profile = section[1].trim();
		const id = /^\s*granted_sso_account_id\s*=\s*(\S+)/.exec(line);
		if (id && profile) ids.set(profile, id[1]);
	}
	return ids;
}

function granted(profile: string, signal?: AbortSignal): Promise<Credentials> {
	const args = ["credential-process", "--auto-login", "--profile", profile];
	return new Promise((resolve, reject) => {
		execFile("granted", args, { signal, timeout: LOGIN_TIMEOUT_MS }, (err, stdout, stderr) => {
			if (err) return reject(new Error(`granted credential-process failed for ${profile}: ${(stderr || err.message).replace(/\x1b\[[0-9;]*m/g, "").trim()}`));
			try {
				resolve(JSON.parse(stdout) as Credentials);
			} catch (e) {
				reject(new Error(`granted credential-process returned invalid JSON: ${e}`));
			}
		});
	});
}

/** Minimal IMDSv2: token handshake plus the two credential endpoints SDKs use. */
function startImds(creds: Credentials): Promise<{ server: Server; url: string }> {
	const token = randomBytes(32).toString("base64url");
	const credsPath = "/latest/meta-data/iam/security-credentials";
	const credsBody = JSON.stringify({
		Code: "Success",
		LastUpdated: new Date().toISOString(),
		Type: "AWS-HMAC",
		AccessKeyId: creds.AccessKeyId,
		SecretAccessKey: creds.SecretAccessKey,
		Token: creds.SessionToken ?? "",
		Expiration: creds.Expiration ?? new Date(Date.now() + 3600_000).toISOString(),
	});

	const server = createServer((req, res) => {
		const send = (status: number, body: string, headers: Record<string, string> = {}) => {
			res.writeHead(status, { "Content-Type": body.startsWith("{") ? "application/json" : "text/plain", ...headers });
			res.end(body);
		};
		const path = (req.url ?? "").split("?")[0];

		if (req.method === "PUT" && path === "/latest/api/token") {
			const ttl = req.headers["x-aws-ec2-metadata-token-ttl-seconds"];
			if (req.headers["x-forwarded-for"] || typeof ttl !== "string") return send(400, "Bad token request");
			// Go SDK v2 requires the TTL echoed back.
			return send(200, token, { "X-Aws-Ec2-Metadata-Token-Ttl-Seconds": ttl });
		}
		if (req.method !== "GET") return send(405, "Method not allowed");
		if (req.headers["x-aws-ec2-metadata-token"] !== token) return send(401, "Unauthorized");

		if (path === credsPath || path === `${credsPath}/`) return send(200, ROLE_NAME);
		if (path === `${credsPath}/${ROLE_NAME}`) return send(200, credsBody);
		return send(404, "Not found");
	});

	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			resolve({ server, url: `http://127.0.0.1:${port}` });
		});
	});
}

function stopImds(server: Server) {
	server.close();
	server.closeAllConnections();
}

export default function (pi: ExtensionAPI) {
	const config = loadConfig();
	const profiles = config.allowedProfiles ?? [];
	if (profiles.length === 0) return;

	const defaultRegion = config.region ?? DEFAULT_REGION;
	const ids = accountIds();
	const profileList = profiles.map((p) => (ids.has(p) ? `${p} (account ${ids.get(p)})` : p)).join(", ");

	pi.registerTool({
		name: "aws_bash",
		label: "aws bash",
		description:
			"Run a bash command (sandboxed, like the bash tool) with AWS credentials for an approved read-only profile. " +
			"Plain bash has no AWS credentials, so use this for anything that calls AWS: the AWS CLI, SDKs and scripts, " +
			"and DuckDB S3 reads with CREATE SECRET (TYPE s3, PROVIDER credential_chain). " +
			`Profiles: ${profileList}. ` +
			"Never print credentials (no `aws configure export-credentials`, no `env`). " +
			"The result is the bash tool's result plus the profile, account and region the command ran against.",
		exposure: "codemode",
		namespace: {
			name: "aws",
			description:
				"AWS access (AWS CLI, SDKs, DuckDB S3) with approved read-only profiles. " +
				"Plain bash has no AWS credentials: use aws_bash for anything that calls AWS.",
			instructions: [
				`AWS_REGION and AWS_DEFAULT_REGION default to ${defaultRegion}; pass region to override.`,
				`timeout defaults to ${DEFAULT_TIMEOUT_S}s; raise it for long queries.`,
				"Credentials last for the command only; background processes lose them when it exits.",
				"Prefer one call that does more (CloudWatch Logs Insights over many log groups, `--output json` and parse it) over many small calls.",
			].join("\n"),
		},
		parameters: Type.Object({
			profile: Type.Union(profiles.map((p) => Type.Literal(p))),
			command: Type.String({ description: "Bash command, e.g. `aws sts get-caller-identity`" }),
			region: Type.Optional(Type.String({ description: `AWS region (default ${defaultRegion})` })),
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
			const region = params.region ?? defaultRegion;

			// Fetch credentials (and log in if needed) here, not inside an SDK's short IMDS timeout.
			const creds = await granted(params.profile, signal);

			const { server, url } = await startImds(creds);
			try {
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
				const out = { ...bash, profile: params.profile, account_id: ids.get(params.profile), region };
				return {
					content: outcome.result.content,
					structuredContent: toJson(out),
					details: undefined,
					...(outcome.isError ? { isError: true } : {}),
				};
			} finally {
				stopImds(server);
			}
		},
	});
}
