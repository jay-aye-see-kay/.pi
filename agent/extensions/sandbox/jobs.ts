import type { AgentToolResult, BashToolDetails, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateTail } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ActivityUi, type ActivityState } from "../lib/activity";
import { secretRedactor } from "../secrets";

type Result = AgentToolResult<BashToolDetails | undefined>;
type Run = (signal: AbortSignal, update: (result: Result) => void) => Promise<Result>;
const DEFAULT_WAIT = 30;
export const waitSec = Type.Optional(Type.Number({
	minimum: 0, maximum: 240, description: "Foreground seconds (default 30, max 240; 0 returns immediately). Independent of command timeout.",
}));
const status = Type.Union([Type.Literal("completed"), Type.Literal("failed")]);
export const running = Type.Object({ status: Type.Literal("running"), id: Type.String() });
export const finished = Type.Object({ status });
const summary = Type.Object({
	id: Type.String(), uiLabel: Type.String(), startedAt: Type.Number(),
	status: Type.Union([status, Type.Literal("running"), Type.Literal("cancelled")]),
});
const snapshot = Type.Object({
	...summary.properties, output: Type.String(), truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String()), full_output_error: Type.Optional(Type.String()),
	exit_code: Type.Optional(Type.Number()), wall_time_seconds: Type.Optional(Type.Number()),
});
type Snapshot = Type.Static<typeof snapshot>;
type Job = { view: Snapshot; controller: AbortController; waiters: Set<() => void> };

function structured(data: unknown): Result {
	const text = JSON.stringify(data);
	return { content: [{ type: "text", text }], structuredContent: JSON.parse(text), details: undefined };
}

function tail(value: string, lines = 100, limit = 8192) {
	// Copy the slice: a substring can keep the entire Pi result alive.
	return Buffer.from(value.slice(-limit).split("\n").slice(-lines).join("\n")).toString();
}

function capture(view: Snapshot, result: Result) {
	const fields = result.structuredContent as Partial<Snapshot> | undefined;
	const text = fields?.output ?? result.content.map(c => c.type === "text" ? c.text : "").join("\n");
	const retained = truncateTail(secretRedactor()(text));
	view.output = retained.content;
	view.truncated = retained.truncated || !!fields?.truncated || !!result.details?.truncation;
	view.full_output_path = result.details?.fullOutputPath ?? fields?.full_output_path;
	view.full_output_error = result.details?.fullOutputError ?? fields?.full_output_error;
	view.exit_code = fields?.exit_code;
	view.wall_time_seconds = fields?.wall_time_seconds;
}

export class BashJobs {
	private next = 1;
	private history = new Map<string, Job>();
	private active = new Map<AbortController, Promise<void>>();
	private release = new Set<() => void>();
	private closed = false;
	private steeringPending = false;
	private pi: ExtensionAPI;
	private ui?: ActivityUi;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
		pi.on("session_start", (_, ctx) => {
			if (ctx.mode === "tui") this.ui = new ActivityUi(ctx.ui, "jobs");
		});
		// A steer can arrive during generation, before the next tool starts.
		// Remember it until Pi delivers the user message, not just for live waits.
		pi.on("input", (event, ctx) => {
			if (event.source === "extension" || event.streamingBehavior !== "steer") return;
			this.steeringPending = true;
			// Input hooks run before Pi queues the message.
			setImmediate(() => {
				if (this.closed || !this.steeringPending) return;
				if (!ctx.hasPendingMessages()) { this.steeringPending = false; return; }
				for (const release of [...this.release]) release();
			});
		});
		pi.on("message_start", ({ message }) => {
			if (message.role === "user") this.steeringPending = false;
		});
		pi.on("agent_end", () => { this.steeringPending = false; });
		this.registerTools();
	}

	get busy() { return this.active.size > 0; }

	async shutdown() {
		this.closed = true;
		for (const controller of this.active.keys()) controller.abort();
		await Promise.allSettled(this.active.values());
		this.history.clear();
		this.ui?.dispose();
	}

	// One owner for the entire run. Only the foreground forwards cancellation
	// and updates; the script/tool signal may abort as soon as we return.
	async execute(params: { command: string; waitSec?: number; uiLabel?: string }, ctx: { hasPendingMessages(): boolean }, signal: AbortSignal | undefined,
		onUpdate: ((result: Result) => void) | undefined, run: Run): Promise<Result> {
		signal?.throwIfAborted();
		if (this.closed) throw new Error("Session shutting down");
		const controller = new AbortController();
		const startedAt = Date.now();
		const seconds = this.steeringPending && ctx.hasPendingMessages() ? 0 : params.waitSec ?? DEFAULT_WAIT;
		let latest: Result | undefined;
		let job: Job | undefined;
		return new Promise<Result>((resolve, reject) => {
			const abort = () => controller.abort();
			const cleanup = () => {
				clearTimeout(timer);
				this.release.delete(detach);
				signal?.removeEventListener("abort", abort);
			};
			const detach = () => {
				if (controller.signal.aborted || job) return;
				cleanup();
				const id = `job-${this.next++}`;
				const label = params.uiLabel?.trim() || params.command.trim().split("\n", 1)[0] || "bash";
				const uiLabel = secretRedactor()(label).replace(/[\p{Cc}\s]+/gu, " ").slice(0, 120);
				const view: Snapshot = { id, uiLabel, startedAt, status: "running", output: "", truncated: false };
				if (latest) capture(view, latest);
				latest = undefined;
				job = { view, controller, waiters: new Set() };
				this.history.set(id, job);
				resolve(structured({ status: "running", id }));
				this.refresh();
			};
			const timer = setTimeout(detach, seconds * 1000);
			this.release.add(detach);
			signal?.addEventListener("abort", abort, { once: true });
			if (seconds === 0) detach();
			const work = async () => {
				try {
					controller.signal.throwIfAborted();
					const result = await run(controller.signal, update => {
						if (job) capture(job.view, update);
						else { latest = update; onUpdate?.(update); }
					});
					const status = result.isError ? "failed" : "completed";
					if (job) {
						capture(job.view, result);
						job.view.status = status;
					} else {
						resolve({ ...result, structuredContent: { ...result.structuredContent as object, status } });
					}
				} catch (error) {
					if (!job) reject(error);
					else {
						job.view.status = "failed";
						const text = secretRedactor()(error instanceof Error ? error.message : String(error));
						job.view.output = truncateTail(text).content;
						job.view.truncated ||= job.view.output !== text;
					}
				} finally {
					cleanup();
					this.active.delete(controller);
					if (job) {
						this.finish(job);
						this.refresh();
					}
				}
			};
			this.active.set(controller, Promise.resolve().then(work));
		});
	}

	private finish({ view, controller, waiters }: Job) {
		if (controller.signal.aborted) view.status = "cancelled";
		if (waiters.size) {
			for (const done of waiters) done();
		} else if (!this.closed && view.status !== "cancelled") {
			const preview = tail(view.output, 10, 1200);
			const exit = view.exit_code === undefined ? "" : ` (exit ${view.exit_code})`;
			try {
				this.pi.sendMessage({
					customType: "bash-job", display: false,
					content: `Bash ${view.id} (${view.uiLabel}) ${view.status}${exit}. Output preview:\n${preview}`,
				}, { triggerTurn: true, deliverAs: "steer" });
			} catch {
				// Best effort, like subagent completion. History remains available.
			}
		}
	}

	private refresh() {
		if (!this.ui || this.closed) return;
		const active: ActivityState["active"] = [];
		for (const { view: { id, status, startedAt, uiLabel } } of this.history.values()) {
			if (status === "running") active.push({ id, startedAt, uiLabel: `${id} · ${uiLabel}` });
		}
		this.ui.update({ active });
	}

	private get(id: string) {
		const job = this.history.get(id);
		if (!job) throw new Error(`Unknown bash job: ${id}`);
		return job;
	}

	private wait(job: Job, seconds: number, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const result = () => structured(job.view.status === "running"
			? { status: "running", id: job.view.id } : job.view);
		if (job.view.status !== "running" || seconds === 0) return result();
		return new Promise<Result>((resolve, reject) => {
			const done = () => {
				clearTimeout(timer);
				job.waiters.delete(done);
				this.release.delete(done);
				signal?.removeEventListener("abort", done);
				if (signal?.aborted) reject(signal.reason);
				else resolve(result());
			};
			const timer = setTimeout(done, seconds * 1000);
			job.waiters.add(done);
			this.release.add(done);
			signal?.addEventListener("abort", done, { once: true });
		});
	}

	private registerTools() {
		const common = {
			exposure: "codemode" as const,
			namespace: { name: "jobs", description: "Session bash jobs. Completion starts a new turn if idle. End your turn rather than polling or looping around waits." },
		};
		const id = Type.String();
		this.pi.registerTool({
			...common, name: "jobs__list", label: "jobs.list", description: "Background bash jobs only, without output.",
			parameters: Type.Object({}), outputSchema: Type.Array(summary),
			execute: async () => structured([...this.history.values()].map(({ view: { id, uiLabel, startedAt, status } }) =>
				({ id, uiLabel, startedAt, status }))),
		});
		this.pi.registerTool({
			...common, name: "jobs__inspect", label: "jobs.inspect", description: "Latest output (up to 2000 lines / 50 KiB) and Pi file path if available. Optionally limit to fewer recent lines.",
			parameters: Type.Object({ id, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })) }), outputSchema: snapshot,
			execute: async (_, { id, limit }) => {
				const { view } = this.get(id);
				if (!limit) return structured(view);
				const tail = truncateTail(view.output, { maxLines: limit });
				return structured({ ...view, output: tail.content, truncated: view.truncated || tail.truncated });
			},
		});
		this.pi.registerTool({
			...common, name: "jobs__wait", label: "jobs.wait", description: "Wait only if a script needs the final snapshot directly. The snapshot is not consumed. On expiry or user steering, returns {status: 'running', id}. Return control to the agent instead of retrying; completion is reported automatically. Cancelling ends only this wait.",
			parameters: Type.Object({ id, waitSec }), outputSchema: Type.Union([running, snapshot]),
			execute: async (_, params, signal, _update, ctx) => this.wait(this.get(params.id),
				this.steeringPending && ctx.hasPendingMessages() ? 0 : params.waitSec ?? DEFAULT_WAIT, signal),
		});
		this.pi.registerTool({
			...common, name: "jobs__stop", label: "jobs.stop", description: "Cancel a running bash job and wait for cleanup.",
			parameters: Type.Object({ id }), outputSchema: snapshot,
			execute: async (_, { id }) => {
				const { controller, view } = this.get(id);
				controller.abort();
				await this.active.get(controller);
				return structured(view);
			},
		});
	}
}
