import { execFile } from "node:child_process";

const LOGIN_TIMEOUT_MS = 5 * 60_000;

export interface Credentials {
	AccessKeyId: string;
	SecretAccessKey: string;
	SessionToken?: string;
	Expiration?: string;
}

/**
 * Fetch AWS credentials for `profile` with `granted credential-process --auto-login`. Any browser
 * login happens here, so callers run it before an SDK or CLI with a short credential timeout.
 */
export function granted(profile: string, signal?: AbortSignal): Promise<Credentials> {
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
