import type {
  JsonAgentSessionEvent,
  RpcCommand,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResponse,
  RpcSessionState,
} from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { SHUTDOWN_GRACE_MS } from "./types";

const MAX_STDERR_BYTES = 16 * 1024;
const BLOCKING_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);

export interface RpcExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  spawnError?: Error;
}

export interface RpcProcessOptions {
  cwd: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  executable?: string;
  onEvent?: (event: JsonAgentSessionEvent) => void;
  onExit?: (info: RpcExitInfo) => void;
}

interface PendingCommand {
  command: string;
  resolve: (response: RpcResponse) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Thin Pi RPC subprocess client.
 *
 * Uses strict LF-only JSONL framing (never Node's `readline`, which splits on
 * U+2028/U+2029), drains stdout continuously, bounds stderr diagnostics, and
 * auto-cancels blocking extension UI requests (`select`/`confirm`/`input`/`editor`)
 * so headless children never hang or auto-grant permissions.
 */
export class RpcSubprocess {
  readonly child: ChildProcess;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly onEvent?: (event: JsonAgentSessionEvent) => void;
  private readonly onExit?: (info: RpcExitInfo) => void;

  private stdoutBuffer = "";
  private stderrChunks: string[] = [];
  private stderrBytes = 0;
  private exited = false;
  private exitInfo: RpcExitInfo | null = null;
  private exitResolvers: Array<(info: RpcExitInfo) => void> = [];

  private sandboxVerified = false;
  private lastErrorNotification: string | null = null;

  constructor(opts: RpcProcessOptions) {
    this.onEvent = opts.onEvent;
    this.onExit = opts.onExit;

    const exe = opts.executable ?? "pi";
    this.child = spawn(exe, opts.args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => this.handleStdoutChunk(chunk));

    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => this.appendStderr(chunk));

    // Prevent unhandled EPIPE if the child exits while we write to stdin.
    this.child.stdin?.on("error", () => {});

    this.child.on("error", (err) => {
      this.handleProcessClose(null, null, err);
    });

    this.child.on("close", (code, signal) => {
      this.handleProcessClose(code, signal);
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get isExited(): boolean {
    return this.exited;
  }

  get isSandboxVerified(): boolean {
    return this.sandboxVerified;
  }

  get sandboxFailureReason(): string | null {
    return this.lastErrorNotification;
  }

  get stderrText(): string {
    return this.stderrChunks.join("");
  }

  waitForExit(): Promise<RpcExitInfo> {
    if (this.exitInfo) return Promise.resolve(this.exitInfo);
    return new Promise((resolve) => this.exitResolvers.push(resolve));
  }

  private appendStderr(chunk: string): void {
    const bytes = Buffer.byteLength(chunk, "utf8");
    this.stderrChunks.push(chunk);
    this.stderrBytes += bytes;
    while (this.stderrBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 1) {
      const removed = this.stderrChunks.shift()!;
      this.stderrBytes -= Buffer.byteLength(removed, "utf8");
    }
    if (this.stderrBytes > MAX_STDERR_BYTES && this.stderrChunks.length === 1) {
      const s = this.stderrChunks[0];
      const sliced = s.slice(Math.max(0, s.length - MAX_STDERR_BYTES));
      this.stderrChunks[0] = sliced;
      this.stderrBytes = Buffer.byteLength(sliced, "utf8");
    }
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    let nl = this.stdoutBuffer.indexOf("\n");
    while (nl !== -1) {
      let line = this.stdoutBuffer.slice(0, nl);
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) this.handleLine(line);
      nl = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object") return;
      record = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const type = record.type;
    if (type === "response") {
      const resp = record as unknown as RpcResponse;
      if (resp.id && this.pending.has(resp.id)) {
        const p = this.pending.get(resp.id)!;
        this.pending.delete(resp.id);
        if (p.timer) clearTimeout(p.timer);
        p.resolve(resp);
      }
      return;
    }

    if (type === "extension_ui_request") {
      this.handleExtensionUIRequest(record as unknown as RpcExtensionUIRequest);
      return;
    }

    if (type === "extension_error") {
      if (typeof record.error === "string") this.lastErrorNotification = record.error;
      return;
    }

    this.onEvent?.(record as unknown as JsonAgentSessionEvent);
  }

  private handleExtensionUIRequest(req: RpcExtensionUIRequest): void {
    if (BLOCKING_UI_METHODS.has(req.method)) {
      // Immediately cancel any blocking dialog by ID so the child never hangs
      // waiting for a UI or auto-grants permission.
      const response: RpcExtensionUIResponse = {
        type: "extension_ui_response",
        id: req.id,
        cancelled: true,
      };
      this.writeJsonLine(response);
      return;
    }

    if (req.method === "setStatus" && req.statusKey === "subagent-sandbox") {
      this.sandboxVerified = req.statusText === "active";
      return;
    }

    if (req.method === "notify" && req.notifyType === "error" && typeof req.message === "string") {
      this.lastErrorNotification = req.message;
    }
  }

  private writeJsonLine(obj: object): void {
    if (this.exited || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return;
    }
    try {
      this.child.stdin.write(JSON.stringify(obj) + "\n");
    } catch {
      // Ignore write errors if process is closing
    }
  }

  private handleProcessClose(code: number | null, signal: NodeJS.Signals | null, spawnError?: Error): void {
    if (this.exited) return;
    this.exited = true;

    // Flush any remaining trailing line without newline
    if (this.stdoutBuffer.trim().length > 0) {
      const trailing = this.stdoutBuffer.endsWith("\r") ? this.stdoutBuffer.slice(0, -1) : this.stdoutBuffer;
      this.stdoutBuffer = "";
      this.handleLine(trailing);
    }

    const info: RpcExitInfo = {
      code,
      signal,
      stderr: this.stderrText,
      ...(spawnError ? { spawnError } : {}),
    };
    this.exitInfo = info;

    const reason = spawnError
      ? `Child process failed to spawn: ${spawnError.message}`
      : `Child process exited before responding (code=${code ?? "null"}, signal=${signal ?? "null"})${
          this.sandboxFailureReason ? `: ${this.sandboxFailureReason}` : info.stderr.trim() ? `: ${info.stderr.trim().slice(-400)}` : ""
        }`;

    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(`${p.command}: ${reason}`));
    }

    for (const resolve of this.exitResolvers.splice(0)) {
      resolve(info);
    }

    this.onExit?.(info);
  }

  sendCommand(command: RpcCommand, timeoutMs = 15_000, signal?: AbortSignal): Promise<RpcResponse> {
    if (this.exited) {
      return Promise.reject(new Error(`Cannot send '${command.type}': child process already exited.`));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`Command '${command.type}' aborted.`));
    }

    const id = command.id ?? `req-${randomUUID().slice(0, 8)}`;
    const payload = { ...command, id };

    return new Promise<RpcResponse>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(new Error(`Command '${command.type}' aborted.`));
      };

      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          signal?.removeEventListener("abort", onAbort);
          reject(new Error(`Command '${command.type}' timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, {
        command: command.type,
        timer,
        resolve: (resp) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(resp);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      this.writeJsonLine(payload);
    });
  }

  async getState(timeoutMs = 15_000, signal?: AbortSignal): Promise<RpcSessionState> {
    const resp = await this.sendCommand({ type: "get_state" }, timeoutMs, signal);
    if (!resp.success) {
      throw new Error(`get_state failed: ${resp.error}`);
    }
    return (resp as Extract<RpcResponse, { command: "get_state"; success: true }>).data;
  }

  async prompt(
    message: string,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<{ disposition: "started" | "queued" | "handled" }> {
    const resp = await this.sendCommand({ type: "prompt", message }, timeoutMs, signal);
    if (!resp.success) {
      throw new Error(`prompt failed: ${resp.error}`);
    }
    const data = (resp as Extract<RpcResponse, { command: "prompt"; success: true }>).data;
    return { disposition: data.disposition };
  }

  async steer(message: string, timeoutMs = 10_000): Promise<{ disposition: "queued" | "handled" }> {
    const resp = await this.sendCommand({ type: "steer", message }, timeoutMs);
    if (!resp.success) {
      throw new Error(`steer failed: ${resp.error}`);
    }
    const data = (resp as Extract<RpcResponse, { command: "steer"; success: true }>).data;
    return { disposition: data.disposition };
  }

  async clearQueue(timeoutMs = 5_000): Promise<void> {
    const resp = await this.sendCommand({ type: "clear_queue" }, timeoutMs);
    if (!resp.success) {
      throw new Error(`clear_queue failed: ${resp.error}`);
    }
  }

  async abort(timeoutMs = 10_000): Promise<void> {
    const resp = await this.sendCommand({ type: "abort" }, timeoutMs);
    if (!resp.success) {
      throw new Error(`abort failed: ${resp.error}`);
    }
  }

  /**
   * Orderly shutdown: close stdin so Pi disposes cleanly, then escalate to
   * SIGTERM and finally SIGKILL if the child does not exit within graceMs.
   */
  async shutdownOrderly(graceMs = SHUTDOWN_GRACE_MS): Promise<RpcExitInfo> {
    if (this.exitInfo) return this.exitInfo;

    try {
      if (this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.end();
      }
    } catch {
      // ignore
    }

    const waitExit = this.waitForExit();
    const first = await raceTimeout(waitExit, graceMs);
    if (first !== "timeout") return first;

    try {
      this.child.kill("SIGTERM");
    } catch {
      // ignore
    }

    const second = await raceTimeout(waitExit, Math.min(graceMs, 2_000));
    if (second !== "timeout") return second;

    try {
      this.child.kill("SIGKILL");
    } catch {
      // ignore
    }

    return waitExit;
  }

  killNow(): void {
    if (this.exited) return;
    try {
      this.child.stdin?.destroy();
    } catch {
      // ignore
    }
    try {
      this.child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      () => {
        clearTimeout(timer);
        resolve("timeout");
      },
    );
  });
}
