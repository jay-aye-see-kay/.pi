/** Environment for running the user's own `claude` CLI from pi. */

// Credential-ish vars pi or its extensions may hold; claude must not inherit them.
export const STRIP_ENV = [
  "GITHUB_TOKEN",
  "GITHUB_PERSONAL_TOKEN",
  "GH_TOKEN",
  "BUILDKITE_API_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "PI_CLAUDE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CONFIG_DIR", // must use the default dir, where the real login lives
];

export function claudeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const k of STRIP_ENV) delete env[k];
  return env;
}
