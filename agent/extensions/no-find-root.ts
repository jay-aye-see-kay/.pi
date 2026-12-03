/**
 * Block `find /` in bash tool calls: it walks the whole filesystem and can
 * run for 10+ minutes. The model gets a reason telling it to scope the search.
 * A shallow `find / -maxdepth N` (N <= MAX_DEPTH) is allowed.
 */

import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const FIND_ROOT = /\bfind\s+\/(?=\s|$|[;|&)])/;
const MAXDEPTH = /\s-maxdepth\s+(\d+)/;
const MAX_DEPTH = 4;

// True if any `find /` in the command lacks a shallow -maxdepth. The check
// runs per command segment so `find /; echo -maxdepth 1` doesn't slip through.
function hasUnboundedFindRoot(command: string): boolean {
	return command
		.split(/[;&|\n()`]|\$\(/)
		.filter((seg) => FIND_ROOT.test(seg))
		.some((seg) => {
			const m = MAXDEPTH.exec(seg);
			return !m || Number(m[1]) > MAX_DEPTH;
		});
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event) => {
		if (!isToolCallEventType("bash", event)) return undefined;
		if (!hasUnboundedFindRoot(event.input.command)) return undefined;
		return {
			block: true,
			reason:
				"Blocked: `find /` searches the whole filesystem and can take 10+ minutes. " +
				"Search a specific directory instead (e.g. the project, ~/.pi, /usr/local, " +
				`/opt/homebrew), add -maxdepth (${MAX_DEPTH} or less), or use \`fd\`/\`rg --files\` scoped to a path. ` +
				"For binaries use `which`/`command -v`; for macOS files try `mdfind`.",
		};
	});
}
