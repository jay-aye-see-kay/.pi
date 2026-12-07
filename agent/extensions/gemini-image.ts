/**
 * Gemini image generation for codemode scripts: `generate_image({ prompt, model?, images?, out? })`
 * resolves to `{ model, mimeType, image, path?, text? }`; show it with `image(result.image)`.
 *
 * Nothing is written to disk unless `out` is given: codemode's `image()` already saves each image it
 * shows to a temp file and prints the path, so saving here too would duplicate it.
 *
 * Wraps the `gemini` MCP server (agent-workflows `apps/gemini`, dev front door) through
 * `ctx.executeTool`, so pi's MCP client owns the front-door OAuth session and refresh. The server
 * returns a one-hour presigned S3 URL; this tool downloads it and saves the image, so neither the
 * URL nor base64 input images pass through the model. Input images are file paths read here.
 *
 * Models: gemini-nano-banana-2.1 (default; fast, fine for most images and edits) and gemini-3-pro-image
 * (slower, reasons first; complex instructions, legible text, brand/style consistency). The model is
 * always sent, since the server's own default is the older gemini-3.1-flash-image.
 *
 * Editing: input images go to the model with the prompt, and the prompt says how to use them. Patterns
 * from Google's image generation guide: add/remove/modify an element ("Using the provided image of X,
 * add Y..."); change one area only ("change only the [element] to [new]; keep everything else exactly
 * the same"); restyle ("Transform the provided photo into [style], preserving the composition");
 * combine images ("Take [element from image 1] and place it on [element from image 2]..."); keep
 * details intact (describe the face or logo that must not change). Calls are stateless, so to keep
 * editing, pass the previous result's path. The server takes up to 4 images of 7 MB each, but they
 * travel base64 in one request, so the real limit may be a Lambda payload cap of a few MB in total.
 * The server sets no aspect ratio or size: output matches an input image's shape, else the model picks.
 *
 * Needs `mcp__gemini__generate_image` callable: in mcp.json give the server `"exposure": "hidden"`
 * and `"toolExposure": { "generate_image": "codemode" }`.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { Type } from "typebox";

const MCP_TOOL = "mcp__gemini__generate_image";
const MODELS = ["gemini-nano-banana-2.1", "gemini-3-pro-image"] as const;
const INPUT_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
};
const OUTPUT_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

type Json = NonNullable<AgentToolResult<unknown>["structuredContent"]>;

const expandPath = (p: string, cwd: string) =>
	p.startsWith("~/") ? join(homedir(), p.slice(2)) : isAbsolute(p) ? p : resolve(cwd, p);

const textOf = (r: AgentToolResult<unknown>) =>
	r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n").trim();

async function readInputImage(path: string) {
	const mimeType = INPUT_MIME[extname(path).toLowerCase()];
	if (!mimeType) throw new Error(`${path}: input images must be .png, .jpg, .jpeg or .webp`);
	return { mimeType, data: (await readFile(path)).toString("base64") };
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "generate_image",
		label: "generate image",
		description:
			"The preferred way to generate or edit images: use this, not `models.generateImages()` or the gemini MCP server. " +
			"Gemini (Nano Banana). Resolves to `{ model, mimeType, image, path?, text? }` (`text` is any note from the model). " +
			"Show it with `image(result.image)`, which saves it to a temp file and prints the path; " +
			"pass `out` to also save it to a chosen path. " +
			"To edit, pass `images` and say in the prompt what to do with them, e.g. " +
			'"Using the provided image, change only the sky to a sunset; keep everything else exactly the same" (one area), ' +
			'"Transform the provided photo into a watercolour, preserving the composition" (restyle), ' +
			'"Place the logo from image 2 on the mug in image 1" (combine). ' +
			"Each call starts fresh: to keep editing, pass the previous result's path. " +
			"Aspect ratio and size can't be set: output matches an input image's shape, else describe the shape in the prompt. " +
			"Each call is billed: don't make throwaway calls.",
		exposure: "codemode",
		namespace: {
			name: "gemini",
			description: "Preferred image generation and editing (Gemini / Nano Banana): use generate_image.",
		},
		reachesTools: () => [MCP_TOOL],
		parameters: Type.Object({
			prompt: Type.String({ description: "What to generate, or how to change the input images (max 8000 chars)" }),
			model: Type.Optional(
				Type.Union(MODELS.map((m) => Type.Literal(m)), {
					description:
						`Default ${MODELS[0]}: fast, good for most images and edits. ` +
						`${MODELS[1]}: slower and reasons first; use for complex or many-part instructions, legible text ` +
						"(infographics, diagrams), brand or style consistency, or when the default's result isn't good enough",
				}),
			),
			images: Type.Optional(
				Type.Array(Type.String(), {
					maxItems: 4,
					description:
						"Input image file paths (png/jpeg/webp), sent with the prompt; the prompt says how to use them " +
						"(edit, restyle, combine, reference). To keep editing a result, pass the path image() printed or your out path",
				}),
			),
			out: Type.Optional(
				Type.String({ description: "Also save to this path (extension is set from the image type); unsaved by default" }),
			),
		}),
		outputSchema: Type.Object({
			model: Type.String(),
			mimeType: Type.String(),
			path: Type.Optional(Type.String()),
			text: Type.Optional(Type.String()),
			image: Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() }),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const images = params.images?.length
				? await Promise.all(params.images.map((p) => readInputImage(expandPath(p, ctx.cwd))))
				: undefined;

			const outcome = await ctx.executeTool(
				MCP_TOOL,
				{ prompt: params.prompt, model: params.model ?? MODELS[0], ...(images ? { images } : {}) },
				{ signal },
			);
			const text = textOf(outcome.result);
			if (outcome.isError) throw new Error(text || "generate_image failed");

			let meta: { url?: string; mimeType?: string; model?: string; text?: string };
			try {
				meta = JSON.parse(text);
			} catch {
				throw new Error(`unexpected generate_image result: ${text.slice(0, 200)}`);
			}
			if (!meta.url) throw new Error("generate_image returned no image URL");

			const res = await fetch(meta.url, { signal });
			if (!res.ok) throw new Error(`image download failed: HTTP ${res.status}`);
			const bytes = Buffer.from(await res.arrayBuffer());
			const mimeType = meta.mimeType ?? res.headers.get("content-type") ?? "image/png";
			const ext = OUTPUT_EXT[mimeType] ?? "img";
			const model = meta.model ?? params.model ?? MODELS[0];

			let path: string | undefined;
			if (params.out) {
				path = expandPath(params.out, ctx.cwd).replace(/\.[a-z0-9]+$/i, "") + `.${ext}`;
				await mkdir(dirname(path), { recursive: true });
				await writeFile(path, bytes);
			}

			const image = { type: "image" as const, data: bytes.toString("base64"), mimeType };
			const note = meta.text?.trim() || undefined;
			const summary = `${model}, ${mimeType}, ${Math.round(bytes.length / 1024)}KB${note ? `; model said: ${note}` : ""}`;
			return {
				content: [{ type: "text", text: path ? `Saved ${path} (${summary})` : `Generated (${summary})` }, image],
				structuredContent: { model, mimeType, image, ...(path ? { path } : {}), ...(note ? { text: note } : {}) } as Json,
				details: undefined,
			};
		},
	});
}
