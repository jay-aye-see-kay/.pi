/**
 * Codemode `fetch_image({ url })`: download an image and resolve to an image block, so a script can
 * show a remote image with `image(await tools.fetch_image({ url }))`. codemode's `image()` takes no
 * remote URLs, and scripts have no `fetch`.
 *
 * The download runs `curl` through the (sandboxed) bash tool, so the sandbox's network allowlist
 * and domain prompts still apply; an in-process fetch here would bypass them. The bytes go through a
 * temp file under /tmp (sandbox-writable) that is deleted after reading. Nothing is kept on disk:
 * `image()` saves what it shows and prints the path.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { Type } from "typebox";

const MAX_BYTES = 20 * 1024 * 1024;
const TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

type Json = NonNullable<AgentToolResult<unknown>["structuredContent"]>;

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Image type from the file's first bytes, for servers that send a generic content type. */
function sniff(b: Buffer): string | undefined {
	if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return "image/png";
	if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
	if (b.toString("ascii", 0, 4) === "GIF8") return "image/gif";
	if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
	return undefined;
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "fetch_image",
		label: "fetch image",
		description:
			"Download an image from an http(s) URL, such as a presigned link an MCP tool returned. Resolves to an image block " +
			"`{ type: \"image\", data, mimeType }`: show it with `image(await tools.fetch_image({ url }))`, which also saves it to a " +
			"temp file and prints the path. Use this instead of downloading with bash, and don't print the URL or the data. " +
			"PNG, JPEG, GIF and WebP up to 20 MB. Hosts outside the sandbox's allowed domains are blocked as for bash.",
		exposure: "codemode",
		reachesTools: () => ["bash"],
		parameters: Type.Object({
			url: Type.String({ description: "http(s) URL of the image" }),
		}),
		outputSchema: Type.Object({
			type: Type.Literal("image"),
			data: Type.String(),
			mimeType: Type.String(),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const url = new URL(params.url);
			if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("fetch_image takes http(s) URLs only");

			const path = `/tmp/pi-fetch-image-${randomUUID()}`;
			try {
				const command =
					`curl -sSfL --max-filesize ${MAX_BYTES} --max-time 120 -o ${shellQuote(path)} ` +
					`-w '%{content_type}' ${shellQuote(url.href)}`;
				const outcome = await ctx.executeTool("bash", { command, timeout: 130 }, { signal });
				const out = outcome.result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n").trim();
				if (outcome.isError) throw new Error(`download failed (${url.host}): ${out.slice(0, 500)}`);

				const bytes = await readFile(path);
				const header = out.split("\n").pop()?.split(";")[0]?.trim().toLowerCase() ?? "";
				const mimeType = TYPES.includes(header) ? header : sniff(bytes);
				if (!mimeType) throw new Error(`not a PNG, JPEG, GIF or WebP image (content type: ${header || "none"})`);

				const image = { type: "image" as const, data: bytes.toString("base64"), mimeType };
				return {
					content: [{ type: "text", text: `Fetched ${url.host} (${mimeType}, ${Math.round(bytes.length / 1024)}KB)` }, image],
					structuredContent: image as Json,
					details: undefined,
				};
			} finally {
				await rm(path, { force: true });
			}
		},
	});
}
