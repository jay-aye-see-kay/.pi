/**
 * bash({ awsProfile, awsRegion? }): Granted login and a loopback IMDSv2 broker
 * per invocation, never process-wide credentials. Based on imds-broker
 * (jamestelfer, after Ben Kehoe's imds-credential-server).
 * ~/.pi/agent/aws.json (gitignored, sandbox denyWrite):
 *   { "region": "us-west-2", "allowedProfiles": ["my-account/ReadOnly"] }
 */
import type { AgentToolResult, BashToolDetails } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Type } from "typebox";

const DEFAULT_REGION = "us-west-2";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const ROLE_NAME = "pi-aws";

// Clear credential sources SDKs try before IMDS so the served credentials are always used.
const CREDENTIAL_ENV_PRELUDE = [
	"unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN",
	"unset AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_AUTHORIZATION_TOKEN AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
	"unset AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME AWS_EC2_METADATA_DISABLED",
	"export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null",
].join("\n");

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

function granted(profile: string, signal?: AbortSignal): Promise<Credentials> {
	const args = ["credential-process", "--auto-login", "--profile", profile];
	return new Promise((resolve, reject) => {
		execFile("granted", args, { signal, timeout: LOGIN_TIMEOUT_MS }, (err, stdout) => {
			// Neither stderr nor JSON parse errors are safe to show.
			if (err) return reject(new Error(`Granted login failed for ${profile}`));
			try {
				const creds = JSON.parse(stdout) as Credentials;
				if (!creds.AccessKeyId || !creds.SecretAccessKey) throw new Error();
				resolve(creds);
			} catch {
				reject(new Error("Granted returned invalid credentials"));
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

type Result = AgentToolResult<BashToolDetails | undefined>;

export function awsOptions(config = loadConfig()) {
	const profiles = Array.isArray(config?.allowedProfiles)
		? config.allowedProfiles.filter(p => typeof p === "string" && p.length > 0) : [];
	const defaultRegion = config?.region ?? DEFAULT_REGION;
	return {
		parameters: {
			awsProfile: Type.Optional(profiles.length
				? Type.Union(profiles.map(p => Type.Literal(p)), { description: "Approved read-only AWS profile" })
				: Type.String({ description: "AWS unavailable (no approved profiles)", maxLength: 0 })),
			awsRegion: Type.Optional(Type.String({ description: `Region with awsProfile (default ${defaultRegion})` })),
		},
		validate({ awsProfile, awsRegion }: { awsProfile?: string; awsRegion?: string }) {
			if (awsProfile === undefined && awsRegion !== undefined) throw new Error("awsRegion requires awsProfile");
			if (awsProfile !== undefined && !profiles.includes(awsProfile)) throw new Error("Unapproved AWS profile");
		},
		async run(params: { command: string; awsProfile?: string; awsRegion?: string }, signal: AbortSignal | undefined,
			update: ((result: Result) => void) | undefined,
			execute: (command: string, onUpdate?: (result: Result) => void) => Promise<Result>): Promise<Result> {
			const { command, awsProfile, awsRegion } = params;
			if (awsProfile === undefined) return execute(command, update);
			const region = shellQuote(awsRegion ?? defaultRegion);
			const creds = await granted(awsProfile, signal);
			signal?.throwIfAborted();
			const { server, url } = await startImds(creds);
			const redact = (text: string) => {
				for (const value of [creds.AccessKeyId, creds.SecretAccessKey, creds.SessionToken, url]) {
					if (value) text = text.replaceAll(value, "<redacted>");
				}
				return text;
			};
			try {
				signal?.throwIfAborted();
				const clean = (result: Result): Result => ({
					...result,
					content: result.content.map(c => c.type === "text" ? { ...c, text: redact(c.text) } : c),
					...(result.structuredContent && {
						structuredContent: JSON.parse(redact(JSON.stringify(result.structuredContent))),
					}),
				});
				const script = [
					CREDENTIAL_ENV_PRELUDE,
					`export AWS_EC2_METADATA_SERVICE_ENDPOINT=${shellQuote(url)}`,
					`export AWS_REGION=${region} AWS_DEFAULT_REGION=${region}`,
					command,
				].join("\n");
				return clean(await execute(script, update && (r => update(clean(r)))));
			} catch (error) {
				// Pi timeout/abort errors can include captured output.
				throw new Error(error instanceof Error ? redact(error.message) : "AWS command failed");
			} finally {
				stopImds(server);
			}
		},
	};
}
