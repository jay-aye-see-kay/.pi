// node --test agent/extensions/sandbox/jobs.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

await import(new URL("../lib/test-pi.ts", import.meta.url).href);
const dir = mkdtempSync(join(tmpdir(), "bash-jobs-"));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_SUBAGENT_SANDBOX_PROJECT_DIR = dir;
process.env.PI_SUBAGENT = process.env.PI_SUBAGENT_REQUIRE_SANDBOX = "0";
process.env.PATH = `${dir}:${process.env.PATH}`;
process.env.GITHUB_TOKEN = "fake-test-token-value";
writeFileSync(join(dir, "sandbox.json"), JSON.stringify({ mode: "prompt" }));
writeFileSync(join(dir, "aws.json"), JSON.stringify({ allowedProfiles: ["test"] }));
writeFileSync(join(dir, "granted"), `#!/bin/sh
echo '{"AccessKeyId":"test-access-key","SecretAccessKey":"test-secret-key"}'
`, { mode: 0o700 });
const { default: install } = await import("./index");

// Exercise the registered definition with Pi's real local operations, accumulator,
// update callbacks and renderers. No sandbox daemon, provider or real login.
async function fixture(t: TestContext, hasPendingMessages = () => true) {
	const definitions = new Map<string, ToolDefinition>();
	const events = new Map<string, Function[]>();
	const messages: { content: string; options: unknown }[] = [];
	const statuses = new Map<string, string>();
	const widgets = new Map<string, Function>();
	const ctx = { hasPendingMessages, cwd: dir, sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined }, mode: "tui", hasUI: false, ui: {
		theme: { fg: (_: string, text: string) => text },
		setStatus: statuses.set.bind(statuses), setWidget: widgets.set.bind(widgets),
	} };
	install({
		on(name: string, fn: Function) { events.set(name, [...events.get(name) ?? [], fn]); },
		registerTool(tool: ToolDefinition) {
			assert(!definitions.has(tool.name));
			definitions.set(tool.name, tool);
		},
		registerCommand() {},
		sendMessage({ content }: { content: string }, options: unknown) { messages.push({ content, options }); },
	} as unknown as ExtensionAPI);
	const emit = (name: string, data = {}) => Promise.all((events.get(name) ?? []).map(fn => fn(data, ctx)));
	await emit("session_start");
	const close = async () => { await emit("session_shutdown", { reason: "reload" }); };
	t.after(close);
	const call = async (name: string, params = {}, signal?: AbortSignal, update?: () => void) => {
		const tool = definitions.get(name)!;
		const result = await tool.execute("test", params, signal, update, ctx as never);
		return result.structuredContent as any;
	};
	const firstOutput = async (id: string) => {
		for (let i = 0; i < 150; i++) {
			const view = await call("jobs__inspect", { id });
			if (view.output || view.status !== "running") return view.output;
			await sleep(20);
		}
		assert.fail("No output from job");
	};
	return { call, emit, messages, definitions, close, widgets, statuses, firstOutput };
}

test("sandbox cancellation during wrapping cannot spawn; running cancellation kills the process group", async t => {
	const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
	const { sandboxedBashOps } = await import("./index");
	const ops = sandboxedBashOps(undefined, "offline-test");
	const cleanup = t.mock.method(SandboxManager, "cleanupAfterCommand", () => {});
	t.mock.method(SandboxManager, "wrapWithSandbox", async (command: string) => command);
	const early = new AbortController();
	const wrapping = ops.exec("touch unwanted", dir, { signal: early.signal, onData() {} });
	early.abort();
	await assert.rejects(wrapping, /abort/i);
	assert(!existsSync(join(dir, "unwanted")));
	assert.equal(cleanup.mock.callCount(), 1);

	const active = new AbortController();
	let pid = 0;
	const running = ops.exec("echo $$; exec sleep 10", dir, {
		signal: active.signal,
		onData(data) {
			pid = Number(data.toString());
			active.abort();
		},
	});
	await assert.rejects(running, /abort/i);
	assert(pid > 1);
	assert.throws(() => process.kill(pid, 0), /ESRCH/);
	assert.equal(cleanup.mock.callCount(), 2);
});

test("Pi SDK: direct and codemode share bash; jobs survive the launching script", async t => {
	const { createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager } =
		await import("@earendil-works/pi-coding-agent");
	const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode"] });
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true,
		extensionFactories: [install, createCodemodeExtension({ mode: "on" })],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(dir);
	// Pi attributes nested calls to the last assistant message.
	sessionManager.appendMessage({
		role: "assistant", api: "openai-completions", provider: "test", model: "test",
		content: [], timestamp: Date.now(), stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	});
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, resourceLoader, settingsManager, sessionManager,
	});
	t.after(() => session.dispose());
	writeFileSync(join(dir, "sandbox.json"), JSON.stringify({ enabled: false }));
	try {
		await session.bindExtensions({});
	} finally {
		writeFileSync(join(dir, "sandbox.json"), JSON.stringify({ mode: "prompt" }));
	}
	const active = session.agent.state.tools;
	assert.equal(active.filter(tool => tool.name === "bash").length, 1);
	assert(!active.some(tool => tool.name.startsWith("jobs__")));
	const bash = active.find(tool => tool.name === "bash")!;
	const codemode = active.find(tool => tool.name === "codemode")!;
	const direct = await bash.execute("direct", { command: "printf hello" });
	assert.equal((direct.structuredContent as any).status, "completed");
	const script = async (code: string) => {
		const result = await codemode.execute("script", { code });
		const text = result.content.map(c => c.type === "text" ? c.text : "").join("");
		assert(!result.isError, text);
		return text;
	};
	assert.match(await script('return await tools.bash({command:"printf hello"})'), /completed/);
	await assert.rejects(script('return await tools.bash({command:":",waitSec:241})'), /waitSec/);
	await assert.rejects(script('return await tools.bash({command:":",awsProfile:"invalid"})'), /awsProfile/);
	assert.match(await script('return await tools.bash({command:"sleep 1; printf done", waitSec:0})'), /job-1/);
	assert.match(await script('return await tools.jobs__wait({id:"job-1"})'), /done/);
});

test("AWS calls show the profile above the command", async t => {
	const { definitions } = await fixture(t);
	const { initTheme } = await import("@earendil-works/pi-coding-agent");
	initTheme("light");
	const bash = definitions.get("bash")!;
	const theme = { fg: (_: string, text: string) => text };
	const state = {};
	let lastComponent: unknown;
	const render = (args: object) => {
		const ctx = { args, state, lastComponent, invalidate() {} };
		const component = bash.renderCall!(args as never, theme as never, ctx as never);
		lastComponent = component;
		return component.render(80).map(line => stripVTControlCharacters(line).trimEnd());
	};
	// Arguments stream in, so the profile can arrive after the command.
	assert.deepEqual(render({ command: "aws s3 ls" }), ["$ aws s3 ls"]);
	assert.deepEqual(render({ command: "aws s3 ls", awsProfile: "test" }), ["AWS test", "$ aws s3 ls"]);
	assert.deepEqual(render({ command: "aws s3 ls", awsProfile: "test", awsRegion: "us-west-2" }),
		["AWS test · us-west-2", "$ aws s3 ls"]);
});

test("one native definition, prompt gate, fast results and profile validation", async t => {
	const { call, emit, definitions, messages } = await fixture(t);
	assert(!definitions.has("aws_bash"));
	for (const name of ["list", "inspect", "wait", "stop"]) assert.equal(definitions.get(`jobs__${name}`)?.exposure, "codemode");
	const bash = definitions.get("bash")!;
	assert(bash.renderCall && bash.renderResult && bash.outputSchema);
	const input = { command: "printf ok", awsProfile: "test" };
	assert((await emit("tool_call", { toolName: "bash", input }))[0].block);
	await assert.rejects(call("bash", { ...input, awsProfile: "bad" }), /Unapproved/);
	await assert.rejects(call("bash", { command: ":", awsRegion: "test" }), /requires/);
	await assert.rejects(call("bash", { command: ":", awsRegion: "test", waitSec: 0 }), /requires/);
	const ok = await call("bash", { command: "printf ok" });
	assert.equal(ok.status, "completed");
	assert.equal(ok.output, "ok");
	assert.equal(ok.truncated, false);
	assert.equal(typeof ok.wall_time_seconds, "number");
	const failed = await call("bash", { command: "exit 7" });
	assert.equal(failed.status, "failed");
	assert.equal(failed.exit_code, 7);
	assert.deepEqual(await call("jobs__list"), []);
	assert.deepEqual(messages, []);
});

test("input handled without queueing a message does not detach", async t => {
	const { call, emit } = await fixture(t, () => false);
	const result = call("bash", { command: "sleep .1; printf done" });
	await emit("input", { source: "interactive", streamingBehavior: "steer" });
	assert.equal((await result).output, "done");
	assert.deepEqual(await call("jobs__list"), []);
});

test("steering during generation releases subsequent bash and wait until delivery", async t => {
	const { call, emit } = await fixture(t);
	await emit("input", { source: "interactive", streamingBehavior: "steer" });
	await new Promise<void>(resolve => setImmediate(resolve));
	const job = await call("bash", { command: "sleep .3; printf done", waitSec: 120 });
	assert.equal(job.status, "running");
	assert.deepEqual(await call("jobs__wait", { id: job.id }), job);
	await emit("message_start", { message: { role: "user" } });
	assert.equal((await call("jobs__wait", { id: job.id })).output, "done");
	assert.equal((await call("bash", { command: "printf next" })).output, "next");
});

test("only user steering detaches; no more caller updates, repeatable waits suppress push", async t => {
	const { call, emit, messages, widgets, statuses } = await fixture(t);
	const caller = new AbortController();
	let updates = 0;
	const bash = call("bash", { command: "echo first; sleep .3; echo last", uiLabel: "test" }, caller.signal, () => updates++);
	await emit("input", { source: "extension", streamingBehavior: "steer" });
	await emit("input", { source: "interactive", streamingBehavior: "followUp" });
	assert.deepEqual(await call("jobs__list"), []);
	await emit("input", { source: "interactive", streamingBehavior: "steer" });
	const running = await bash;
	assert.deepEqual(running, { status: "running", id: "job-1" });
	assert(!statuses.has("jobs"));
	const widget = widgets.get("jobs")!({ requestRender() {} }, { fg: (_: string, text: string) => text });
	t.after(() => widget.dispose());
	assert.match(widget.render(80)[0], /job-1 · test/);
	const before = updates;
	caller.abort();
	await emit("message_start", { message: { role: "user" } });
	const arg = { id: running.id };
	const results = await Promise.all([call("jobs__wait", arg), call("jobs__wait", arg)]);
	assert.equal(results[0].output, "first\nlast\n");
	assert.deepEqual(results[0], results[1]);
	assert.deepEqual(await call("jobs__wait", arg), results[0]);
	assert.equal(updates, before);
	assert(!widgets.get("jobs"));
	assert(!statuses.has("jobs"));
	assert.deepEqual(messages, []);
});

test("bounded, cancelled and steered waits release only their waiter; automatic redacted completion", async t => {
	const { call, emit, messages, firstOutput } = await fixture(t);
	const { id } = await call("bash", { command: 'echo ready; sleep .5; echo "$GITHUB_TOKEN"; exit 3', waitSec: .05 });
	assert.deepEqual(await call("jobs__wait", { id, waitSec: .05 }), { status: "running", id });
	assert.match(await firstOutput(id), /ready/);
	const abort = new AbortController();
	const wait = call("jobs__wait", { id }, abort.signal);
	abort.abort();
	await assert.rejects(wait, /abort/i);
	const other = call("jobs__wait", { id });
	await emit("input", { source: "rpc", streamingBehavior: "steer" });
	assert.equal((await other).status, "running");
	for (let i = 0; i < 100 && !messages.length; i++) await sleep(20);
	assert.equal(messages.length, 1);
	assert.deepEqual(messages[0].options, { deliverAs: "steer", triggerTurn: true });
	assert.match(messages[0].content, /failed.*\n.*ready/);
	assert(!messages[0].content.includes(process.env.GITHUB_TOKEN!));
	const view = await call("jobs__inspect", { id });
	assert.equal(view.exit_code, 3);
	assert.equal(view.truncated, false);
	assert(!("output" in (await call("jobs__list"))[0]));
});

test("wait retains medium output; limited inspection is non-consuming", async t => {
	const { call } = await fixture(t);
	const command = "seq 1 1950";
	const { id } = await call("bash", { command, waitSec: 0 });
	const result = await call("jobs__wait", { id });
	assert.equal(result.uiLabel, command);
	assert.equal(result.truncated, false);
	assert.equal(result.output, Array.from({ length: 1950 }, (_, i) => (i + 1) + "\n").join(""));
	const brief = await call("jobs__inspect", { id, limit: 5 });
	assert(brief.truncated);
	assert.match(brief.output, /1950\n?$/);
	assert.deepEqual(await call("jobs__inspect", { id }), result);
});

test("immediate detach: bounded history and Pi's full file even below codemode's 1 MiB threshold", async t => {
	const { call } = await fixture(t);
	const { id } = await call("bash", { command: "seq 1 25000", waitSec: 0 });
	const result = await call("jobs__wait", { id });
	assert(result.truncated);
	assert(Buffer.byteLength(result.output) <= 50 * 1024 && result.output.split("\n").length <= 2001);
	assert.match(result.output, /25000\n?$/);
	assert.deepEqual(await call("jobs__inspect", { id }), result);
	t.after(() => rmSync(result.full_output_path));
	assert.match(readFileSync(result.full_output_path, "utf8"), /^1\n2\n/);
});

test("pre-abort, Escape, stop and shutdown cancel owned processes; timeout is independent", async t => {
	const { call, messages, close, firstOutput } = await fixture(t);
	const command = "echo $$; exec sleep 10";
	await assert.rejects(call("bash", { command, waitSec: 0 }, AbortSignal.abort()));
	const abort = new AbortController();
	const foreground = call("bash", { command }, abort.signal);
	await sleep(50);
	abort.abort();
	await assert.rejects(foreground, /abort/i);
	assert.deepEqual(await call("jobs__list"), []);
	const timed = await call("bash", { command, waitSec: 0, timeout: .1 });
	assert.match((await call("jobs__wait", timed)).output, /timed out/);
	for (const stop of [true, false]) {
		const job = await call("bash", { command, waitSec: 0 });
		const pid = Number(await firstOutput(job.id));
		assert(pid > 1);
		if (stop) assert.equal((await call("jobs__stop", job)).status, "cancelled");
		else await close();
		assert.throws(() => process.kill(pid, 0), /ESRCH/);
	}
	assert.deepEqual(messages, []);
	assert.deepEqual(await call("jobs__list"), []);
	await assert.rejects(call("bash", { command }), /shutting down/);
});

test("fake Granted: broker outlives caller, closes on stop, credentials and endpoint not returned", async t => {
	const { call, firstOutput } = await fixture(t);
	const job = await call("bash", {
		command: 'echo "$AWS_EC2_METADATA_SERVICE_ENDPOINT" > endpoint; echo "$AWS_REGION $AWS_EC2_METADATA_SERVICE_ENDPOINT test-secret-key"; sleep 10',
		awsProfile: "test", awsRegion: "example", waitSec: 0,
	});
	assert.equal(await firstOutput(job.id), "example <redacted> <redacted>\n");
	const endpoint = readFileSync(join(dir, "endpoint"), "utf8").trim();
	assert.equal((await fetch(endpoint)).status, 401);
	const stopped = await call("jobs__stop", job);
	assert(!JSON.stringify(stopped).includes("test-secret-key"));
	await assert.rejects(fetch(endpoint));
});
