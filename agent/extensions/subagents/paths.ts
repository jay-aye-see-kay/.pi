import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Resolve and validate a child working directory.
 *
 * Only the parent's current directory or an existing descendant directory is
 * allowed. Both paths are canonicalised via realpathSync to reject parent
 * traversal, sibling paths, and symlinks escaping the parent root.
 */
export function resolveChildCwd(parentCwd: string, requestedCwd?: string): string {
  let parentReal: string;
  try {
    parentReal = realpathSync(parentCwd);
  } catch (err) {
    throw new Error(`Parent working directory '${parentCwd}' does not exist: ${(err as Error).message}`);
  }

  const candidate = requestedCwd ? resolve(parentCwd, requestedCwd) : parentCwd;
  if (!existsSync(candidate)) {
    throw new Error(`Child working directory does not exist: '${requestedCwd ?? candidate}'`);
  }

  let stat;
  try {
    stat = statSync(candidate);
  } catch (err) {
    throw new Error(`Cannot access child working directory '${candidate}': ${(err as Error).message}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Child working directory is not a directory: '${requestedCwd ?? candidate}'`);
  }

  let childReal: string;
  try {
    childReal = realpathSync(candidate);
  } catch (err) {
    throw new Error(`Cannot canonicalise child working directory '${candidate}': ${(err as Error).message}`);
  }

  const rel = relative(parentReal, childReal);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `Child working directory '${requestedCwd ?? candidate}' resolves to '${childReal}', which is outside the parent working directory '${parentReal}'.`,
    );
  }

  return childReal;
}

interface PartialSandboxConfig {
  mode?: string;
  enabled?: boolean;
}

function readSandboxJson(path: string): PartialSandboxConfig {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as PartialSandboxConfig;
    }
    throw new Error("must be a JSON object");
  } catch (err) {
    throw new Error(`Failed to parse sandbox config '${path}': ${(err as Error).message}`);
  }
}

/**
 * Verify that the effective sandbox policy for the parent allows launching
 * sandboxed children, failing closed if the OS sandbox is disabled, in prompt
 * mode, or unsupported on this platform.
 *
 * Children also receive PI_SUBAGENT_REQUIRE_SANDBOX=1 and
 * PI_SUBAGENT_SANDBOX_PROJECT_DIR=<parentCwd> so that a descendant directory's
 * `.pi/sandbox.json` cannot loosen policy, and startup fails closed if the
 * child does not report an active OS sandbox.
 */
export function verifySandboxPolicy(parentCwd: string, agentDir = getAgentDir(), platform = process.platform): void {
  if (platform !== "darwin" && platform !== "linux") {
    throw new Error(`Subagents require the OS sandbox, which is not supported on platform '${platform}'.`);
  }

  const globalCfg = readSandboxJson(join(agentDir, "sandbox.json"));
  const projectCfg = readSandboxJson(join(parentCwd, ".pi", "sandbox.json"));

  const enabled = projectCfg.enabled ?? globalCfg.enabled ?? true;
  if (enabled === false) {
    throw new Error("Subagents require the OS sandbox, but sandbox is disabled in sandbox.json.");
  }

  const mode = projectCfg.mode ?? globalCfg.mode ?? "sandbox";
  if (mode !== "sandbox") {
    throw new Error(`Subagents require sandbox mode 'sandbox', but effective mode is '${mode}'.`);
  }
}
