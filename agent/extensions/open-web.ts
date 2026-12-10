/**
 * `open_web`: open an http(s) URL in Firefox for the user.
 *
 * The bash tool runs in a sandbox that can't launch apps, but pi itself can. This tool only
 * accepts http(s) URLs and runs `open -a Firefox <url>` without a shell, so it can't open
 * files, apps or other URL schemes. Each call shows a notification so it stays visible.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "typebox";

const run = promisify(execFile);
const BROWSER = "Firefox";

export default function (pi: ExtensionAPI) {
	if (process.platform !== "darwin") return;

	pi.registerTool({
		name: "open_web",
		label: "open web",
		exposure: "codemode",
		description:
			`Open an http(s) URL in the user's browser (${BROWSER}) so they can see it, e.g. a local dev server, ` +
			"a PR, or a report. The `open` command doesn't work in the sandbox, so use this instead. " +
			"You can't see the page or get its content back.",
		parameters: Type.Object({
			url: Type.String({ description: "http:// or https:// URL" }),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			let url: URL;
			try {
				url = new URL(params.url.trim());
			} catch {
				throw new Error(`Not a valid URL: ${params.url}`);
			}
			if (url.protocol !== "http:" && url.protocol !== "https:") {
				throw new Error(`Only http(s) URLs can be opened, got ${url.protocol}`);
			}

			await run("open", ["-a", BROWSER, url.href], { signal, timeout: 10_000 });
			if (ctx.hasUI) ctx.ui.notify(`Opened in ${BROWSER}: ${url.href}`, "info");

			return {
				content: [{ type: "text", text: `Opened ${url.href} in ${BROWSER}.` }],
				details: undefined,
			};
		},
	});
}
