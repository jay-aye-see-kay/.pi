/**
 * Stability AI image editing on Amazon Bedrock for codemode scripts:
 * `edit_image({ op, image, prompt?, ... })` resolves to `{ op, model, mimeType, width, height, image, path?, seed?, preview? }`;
 * show it with `image(result.image)`. Same shape as `generate_image` (gemini-image.ts), so results chain.
 *
 * Config: `bedrockProfile` in `~/.pi/agent/aws.json` (gitignored, sandbox denyWrite), e.g.
 *   { "bedrockProfile": "my-account/BedrockRole" }
 * It is kept out of `allowedProfiles` so `aws_bash` can't use it: this tool only calls InvokeModel.
 * Without it the tool isn't registered.
 *
 * Calls go straight from this (unsandboxed) pi process to Bedrock with the AWS CLI, not through MCP
 * or a Lambda, so there is no 6 MB payload cap; each model's pixel limits apply instead, and are
 * checked here before calling. Credentials come from Granted (lib/granted.ts) and reach the CLI only
 * through its environment; request and response bodies go through a private temp dir.
 *
 * Defaults favour small, fast output. A result over 2048 px on its long side is saved to a file
 * (`out`, else a temp path) and only a 1568 px JPEG preview (macOS `sips`) is returned.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { Type } from "typebox";
import { type Credentials, granted } from "./lib/granted";

const REGION = "us-west-2";
const CALL_TIMEOUT_MS = 5 * 60_000;
const PREVIEW_OVER = 2048;
const PREVIEW_SIZE = 1568;

const OPS = [
	"inpaint",
	"erase",
	"search-replace",
	"search-recolor",
	"remove-background",
	"outpaint",
	"sketch",
	"structure",
	"style-guide",
	"style-transfer",
	"upscale",
] as const;
type Op = (typeof OPS)[number];
const UPSCALES = ["fast", "detail", "creative"] as const;
type Upscale = (typeof UPSCALES)[number];
type Format = "png" | "jpeg" | "webp";

const MODEL: Record<Exclude<Op, "upscale"> | `upscale-${Upscale}`, string> = {
	inpaint: "us.stability.stable-image-inpaint-v1:0",
	erase: "us.stability.stable-image-erase-object-v1:0",
	"search-replace": "us.stability.stable-image-search-replace-v1:0",
	"search-recolor": "us.stability.stable-image-search-recolor-v1:0",
	"remove-background": "us.stability.stable-image-remove-background-v1:0",
	outpaint: "us.stability.stable-outpaint-v1:0",
	sketch: "us.stability.stable-image-control-sketch-v1:0",
	structure: "us.stability.stable-image-control-structure-v1:0",
	"style-guide": "us.stability.stable-image-style-guide-v1:0",
	"style-transfer": "us.stability.stable-style-transfer-v1:0",
	"upscale-fast": "us.stability.stable-fast-upscale-v1:0",
	"upscale-detail": "us.stability.stable-conservative-upscale-v1:0",
	"upscale-creative": "us.stability.stable-creative-upscale-v1:0",
};

const NEEDS_PROMPT = new Set<string>(["inpaint", "search-replace", "search-recolor", "sketch", "structure", "style-guide", "upscale-detail", "upscale-creative"]);

const NO_NEGATIVE = new Set<string>(["erase", "remove-background", "outpaint", "upscale-fast"]);

const INPUT_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const MIME: Record<Format, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };
const EXT: Record<Format, string> = { png: "png", jpeg: "jpg", webp: "webp" };

type Json = NonNullable<AgentToolResult<unknown>["structuredContent"]>;

const expandPath = (p: string, cwd: string) =>
	p.startsWith("~/") ? join(homedir(), p.slice(2)) : isAbsolute(p) ? p : resolve(cwd, p);

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function loadProfile(): string | undefined {
	try {
		return (JSON.parse(readFileSync(join(getAgentDir(), "aws.json"), "utf8")) as { bedrockProfile?: string }).bedrockProfile;
	} catch {
		return undefined;
	}
}

/** Width and height from a PNG, JPEG or WebP header. */
function dimensions(b: Buffer): { width: number; height: number } | undefined {
	if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
	if (b.length > 30 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
		const chunk = b.toString("ascii", 12, 16);
		if (chunk === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
		if (chunk === "VP8L") {
			const bits = b.readUInt32LE(21);
			return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
		}
		if (chunk === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
	}
	if (b[0] === 0xff && b[1] === 0xd8) {
		let i = 2;
		while (i + 9 < b.length) {
			if (b[i] !== 0xff) return undefined;
			const marker = b[i + 1];
			const len = b.readUInt16BE(i + 2);
			// SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC)
			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
				return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
			}
			i += 2 + len;
		}
	}
	return undefined;
}

/** Throws a message naming the model's limit and, where one exists, the option that accepts the image. */
function checkSize(key: string, label: string, b: Buffer) {
	const d = dimensions(b);
	if (!d) return; // unknown header: let Bedrock decide
	const { width: w, height: h } = d;
	const px = w * h;
	const size = `${label} is ${w}x${h}`;
	if (key === "upscale-fast") {
		if (w > 1536 || h > 1536 || px > 1_048_576) throw new Error(`${size}: fast upscale takes at most 1536 px per side and 1 MP; use upscale: "detail"`);
		if (w < 32 || h < 32 || px < 1024) throw new Error(`${size}: fast upscale needs at least 32 px per side`);
		return;
	}
	if (w < 64 || h < 64) throw new Error(`${size}: every side must be at least 64 px`);
	if (key === "upscale-creative") {
		if (px > 1_048_576) throw new Error(`${size}: creative upscale takes at most 1 MP (it's for small or degraded images); use upscale: "detail"`);
		return;
	}
	if (px > 9_437_184) throw new Error(`${size}: over the 9.4 MP limit; shrink it first (e.g. sips -Z 3000)`);
	const ratio = w / h;
	if (ratio > 2.5 || ratio < 0.4) throw new Error(`${size}: aspect ratio must be between 1:2.5 and 2.5:1`);
}

function run(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<void> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { ...opts, timeout: CALL_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, _stdout, stderr) => {
			if (err) return reject(new Error(`${cmd} failed: ${(stderr || err.message).trim().slice(0, 1000)}`));
			resolve();
		});
	});
}

function awsEnv(creds: Credentials): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const k of Object.keys(env)) if (/^AWS_(PROFILE|DEFAULT_PROFILE|ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|CONTAINER_|WEB_IDENTITY|ROLE_)/.test(k)) delete env[k];
	return {
		...env,
		AWS_ACCESS_KEY_ID: creds.AccessKeyId,
		AWS_SECRET_ACCESS_KEY: creds.SecretAccessKey,
		...(creds.SessionToken ? { AWS_SESSION_TOKEN: creds.SessionToken } : {}),
		AWS_REGION: REGION,
		AWS_DEFAULT_REGION: REGION,
		AWS_PAGER: "",
	};
}

export default function (pi: ExtensionAPI) {
	const profile = loadProfile();
	if (!profile) return;

	pi.registerTool({
		name: "edit_image",
		label: "edit image",
		description:
			"Precise edits of existing images (Stability AI on Bedrock): masks, object search, background removal, " +
			"outpainting, sketch/structure control, style, and upscaling. Use generate_image to create images or for " +
			"free-form edits described in words; use this when the edit must leave the rest of the image untouched, " +
			"needs a mask or transparency, or the image is large. " +
			"Resolves to `{ op, model, mimeType, width, height, image, path?, seed?, preview? }`; show it with `image(result.image)`. " +
			"Results over 2048 px are saved to `path` (out, else a temp file) and `image` is a smaller JPEG preview (`preview: true`). " +
			"Chain edits by passing a previous `path` (from out, image()'s printed path, or generate_image's out).",
		exposure: "codemode",
		namespace: {
			name: "bedrock_image",
			description: "Precise image editing (Stability AI on Bedrock): masks, search-and-replace, background removal, outpaint, upscale. Use edit_image.",
		},
		parameters: Type.Object({
			op: Type.Union(OPS.map((o) => Type.Literal(o)), {
				description:
					"inpaint: regenerate the masked area from prompt (needs mask, or transparent pixels in image). " +
					"erase: remove the masked object and fill naturally (needs mask or transparency). " +
					"search-replace: replace the object named in `search` with prompt; no mask needed. " +
					"search-recolor: recolour the object named in `search` as prompt describes. " +
					"remove-background: transparent PNG of the subject. " +
					"outpaint: extend the canvas by `outpaint` px per side. Extend one or two sides per call, about 100-200 px each, and chain calls " +
					"(left, then right, then up+down); all four sides at once tends to paint a frame, mat or blank paper margin. Prompt with " +
					"the scene's content (what is beyond the edges), not the medium: words like 'watercolor painting' invite paper borders. " +
					"sketch: line drawing -> finished image from prompt. " +
					"structure: keep the input's layout and edges, new content from prompt. " +
					"style-guide: new image from prompt in the input's style. " +
					"style-transfer: restyle image to look like style_image. " +
					"upscale: enlarge (see `upscale`)",
			}),
			image: Type.String({ description: "Input image path (png/jpeg/webp)" }),
			prompt: Type.Optional(
				Type.String({
					description:
						"What the result should show. Required for inpaint, search-replace, search-recolor, sketch, structure, style-guide, " +
						"and detail/creative upscale (describe the image). (word:1.5) emphasises, (word:0.5) de-emphasises",
				}),
			),
			search: Type.Optional(Type.String({ description: "search-replace / search-recolor: short description of the object to find, e.g. 'the red mug'" })),
			mask: Type.Optional(Type.String({ description: "inpaint / erase: mask image path, white = change, black = keep. Omit to use image's transparent pixels" })),
			style_image: Type.Optional(Type.String({ description: "style-transfer: path of the image whose style to apply" })),
			outpaint: Type.Optional(
				Type.Object(
					{
						left: Type.Optional(Type.Number()),
						right: Type.Optional(Type.Number()),
						up: Type.Optional(Type.Number()),
						down: Type.Optional(Type.Number()),
					},
					{ description: "outpaint: pixels to add per side (0-2000, at least one)" },
				),
			),
			upscale: Type.Optional(
				Type.Union(UPSCALES.map((u) => Type.Literal(u)), {
					description:
						'Default "fast": 4x in seconds, fine for most uses; input at most 1536 px per side and 1 MP. ' +
						'"detail": up to 4K keeping content as is; use when a large or print-size result is asked for, or the input is too big for fast. ' +
						'"creative": up to 4K, repaints detail; only for small, blurry or heavily compressed inputs (at most 1 MP), as it changes content',
				}),
			),
			strength: Type.Optional(
				Type.Number({
					minimum: 0,
					maximum: 1,
					description:
						"How closely the result follows the input, 0-1; omit for the model's default. Applies to sketch, structure, " +
						"style-guide (style closeness), style-transfer (composition kept), outpaint and detail/creative upscale (lower adds more new detail)",
				}),
			),
			negative_prompt: Type.Optional(Type.String({ description: "What not to show (not for erase, remove-background, outpaint or fast upscale)" })),
			seed: Type.Optional(Type.Number({ description: "Reuse a result's seed to reproduce or make small variations" })),
			format: Type.Optional(
				Type.Union([Type.Literal("png"), Type.Literal("jpeg"), Type.Literal("webp")], {
					description: "Default png. jpeg for photos when a smaller file is wanted. remove-background is always png or webp, to keep transparency",
				}),
			),
			out: Type.Optional(Type.String({ description: "Also save to this path (extension is set from the format)" })),
		}),
		outputSchema: Type.Object({
			op: Type.String(),
			model: Type.String(),
			mimeType: Type.String(),
			width: Type.Optional(Type.Number()),
			height: Type.Optional(Type.Number()),
			path: Type.Optional(Type.String()),
			seed: Type.Optional(Type.Number()),
			preview: Type.Optional(Type.Boolean()),
			image: Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() }),
		}),
		async execute(_id, p, signal, _onUpdate, ctx) {
			const key = p.op === "upscale" ? `upscale-${p.upscale ?? "fast"}` : p.op;
			if (p.op !== "upscale" && p.upscale) throw new Error("`upscale` only applies to op: \"upscale\"");
			const model = MODEL[key as keyof typeof MODEL];
			if (NEEDS_PROMPT.has(key) && !p.prompt) throw new Error(`${key} needs a prompt`);
			if ((p.op === "search-replace" || p.op === "search-recolor") && !p.search) throw new Error(`${p.op} needs \`search\`: the object to find`);
			if (p.op === "style-transfer" && !p.style_image) throw new Error("style-transfer needs `style_image`");
			if (p.op === "outpaint" && !Object.values(p.outpaint ?? {}).some((v) => (v ?? 0) > 0)) throw new Error("outpaint needs at least one of outpaint.left/right/up/down > 0");
			if (p.mask && p.op !== "inpaint" && p.op !== "erase") throw new Error("`mask` only applies to inpaint and erase");

			let format: Format = p.format ?? "png";
			if (p.op === "remove-background" && format === "jpeg") format = "png";

			const load = async (path: string, label: string) => {
				const abs = expandPath(path, ctx.cwd);
				if (!INPUT_MIME[extname(abs).toLowerCase()]) throw new Error(`${path}: images must be .png, .jpg, .jpeg or .webp`);
				const bytes = await readFile(abs);
				checkSize(key, label, bytes);
				return bytes.toString("base64");
			};

			const body: Record<string, unknown> = { output_format: format };
			body[p.op === "style-transfer" ? "init_image" : "image"] = await load(p.image, "image");
			if (p.mask) body.mask = await load(p.mask, "mask");
			if (p.style_image) body.style_image = await load(p.style_image, "style_image");
			if (p.prompt) body.prompt = p.prompt;
			if (p.search) body[p.op === "search-recolor" ? "select_prompt" : "search_prompt"] = p.search;
			if (p.negative_prompt) {
				if (NO_NEGATIVE.has(key)) throw new Error(`${key} doesn't take negative_prompt; describe what to show in prompt instead`);
				body.negative_prompt = p.negative_prompt;
			}
			if (p.seed !== undefined && key !== "remove-background" && key !== "upscale-fast") body.seed = p.seed;
			if (p.op === "outpaint") for (const [side, v] of Object.entries(p.outpaint ?? {})) if (v) body[side] = clamp(Math.round(v), 0, 2000);
			if (p.strength !== undefined) {
				const s = p.strength;
				if (key === "sketch" || key === "structure") body.control_strength = s;
				else if (key === "style-guide") body.fidelity = s;
				else if (key === "style-transfer") body.composition_fidelity = s;
				else if (key === "outpaint") body.creativity = clamp(1 - s, 0.1, 1);
				else if (key === "upscale-detail" || key === "upscale-creative") body.creativity = 0.1 + 0.4 * (1 - s);
				else throw new Error(`\`strength\` doesn't apply to ${key}`);
			}

			const creds = await granted(profile, signal);
			const dir = await mkdtemp(join(tmpdir(), "pi-edit-image-"));
			try {
				const req = join(dir, "request.json");
				const res = join(dir, "response.json");
				await writeFile(req, JSON.stringify(body), { mode: 0o600 });
				await run(
					"aws",
					["bedrock-runtime", "invoke-model", "--region", REGION, "--model-id", model, "--content-type", "application/json",
						"--accept", "application/json", "--cli-read-timeout", "300", "--body", `fileb://${req}`, res],
					{ env: awsEnv(creds), signal },
				);
				const reply = JSON.parse(await readFile(res, "utf8")) as { images?: string[]; seeds?: number[]; finish_reasons?: (string | null)[] };
				const reason = reply.finish_reasons?.[0];
				if (reason) throw new Error(`${key} returned no image: ${reason}`);
				const b64 = reply.images?.[0];
				if (!b64) throw new Error(`${key} returned no image`);

				const bytes = Buffer.from(b64, "base64");
				const mimeType = MIME[format];
				const dims = dimensions(bytes);
				const large = !!dims && Math.max(dims.width, dims.height) > PREVIEW_OVER;

				let path: string | undefined;
				if (p.out || large) {
					path = p.out
						? expandPath(p.out, ctx.cwd).replace(/\.[a-z0-9]+$/i, "") + `.${EXT[format]}`
						: join(tmpdir(), `pi-edit-image-${randomUUID()}.${EXT[format]}`);
					await mkdir(dirname(path), { recursive: true });
					await writeFile(path, bytes);
				}

				let image = { type: "image" as const, data: b64, mimeType };
				if (large && path) {
					const prev = join(dir, "preview.jpg");
					await run("sips", ["-Z", String(PREVIEW_SIZE), "-s", "format", "jpeg", path, "--out", prev], { signal });
					image = { type: "image", data: (await readFile(prev)).toString("base64"), mimeType: "image/jpeg" };
				}

				const seed = reply.seeds?.[0];
				const size = dims ? `${dims.width}x${dims.height}` : "unknown size";
				const summary = `${key}, ${size}, ${mimeType}, ${Math.round(bytes.length / 1024)}KB${seed !== undefined ? `, seed ${seed}` : ""}`;
				const text = path ? `Saved ${path} (${summary})${large ? `; showing a ${PREVIEW_SIZE}px preview` : ""}` : `Edited (${summary})`;
				return {
					content: [{ type: "text", text }, image],
					structuredContent: {
						op: p.op, model, mimeType, ...(dims ?? {}), image,
						...(path ? { path } : {}), ...(seed !== undefined ? { seed } : {}), ...(large ? { preview: true } : {}),
					} as Json,
					details: undefined,
				};
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	});
}
