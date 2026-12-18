// Resolve the same Pi installation and extension imports as the runtime under node --test.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function findPiPackageRoot(): string {
  const candidates: string[] = [];
  if (process.env.PI_PACKAGE_DIR) candidates.push(process.env.PI_PACKAGE_DIR);
  candidates.push(join(homedir(), ".npm-global", "lib", "node_modules", "@earendil-works", "pi-coding-agent"));
  try {
    const npmRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    if (npmRoot) candidates.push(join(npmRoot, "@earendil-works", "pi-coding-agent"));
  } catch {
    // ignore
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, "dist", "index.js"))) return dir;
  }
  throw new Error("Could not locate @earendil-works/pi-coding-agent installation.");
}

const PI_ROOT = findPiPackageRoot();

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { url: pathToFileURL(join(PI_ROOT, "dist", "index.js")).href, shortCircuit: true };
    }
    if (specifier === "@earendil-works/pi-tui" || specifier === "@earendil-works/pi-ai") {
      return {
        url: pathToFileURL(join(PI_ROOT, "node_modules", specifier, "dist", "index.js")).href,
        shortCircuit: true,
      };
    }
    if (specifier === "typebox") {
      return {
        url: pathToFileURL(join(PI_ROOT, "node_modules", "typebox", "build", "index.mjs")).href,
        shortCircuit: true,
      };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".js") &&
      context.parentURL
    ) {
      const candidate = new URL(specifier + ".ts", context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return { url: candidate.href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});
