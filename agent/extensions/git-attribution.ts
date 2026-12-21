import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";

export default function (pi: ExtensionAPI) {
  process.env.GIT_CONFIG_GLOBAL ??= join(import.meta.dirname, "../gitconfig");

  // /reload keeps process.env, including the old secrets.ts committer defaults.
  if (process.env.GIT_COMMITTER_NAME === "pi" && process.env.GIT_COMMITTER_EMAIL === "pi-agent@jackrose.co.nz") {
    delete process.env.GIT_COMMITTER_NAME;
    delete process.env.GIT_COMMITTER_EMAIL;
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.model) process.env.PI_MODEL_NAME = ctx.model.name;
    else delete process.env.PI_MODEL_NAME;
  });
  pi.on("model_select", ({ model }) => {
    process.env.PI_MODEL_NAME = model.name;
  });
}
