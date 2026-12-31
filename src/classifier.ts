import type { ChildProcess } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { CLASSIFIER_RUNNER_SOURCE } from "./classifier-runner.js";
import type { PipedSpawn } from "./types.js";

export interface ClassifierTrim {
  initialBudget: number;
  budgetStep: number;
}

export interface ClassifierManifest {
  id: string;
  maxTokens: number;
  threshold: number;
  trim: ClassifierTrim;
}

export class ClassifierError extends Error {
  constructor(readonly code: string, message = code) {
    super(message);
  }
}

export async function loadClassifierManifest(directory: string): Promise<ClassifierManifest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(directory, "manifest.json"), "utf8"));
  } catch (error) {
    throw new ClassifierError(
      "unavailable",
      `no classifier manifest at ${directory}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ClassifierError("invalid_manifest", "classifier manifest must be an object");
  }
  const record = parsed as Record<string, unknown>;
  const trim = record.trim as Record<string, unknown> | undefined;
  const maxTokens = record.maxTokens;
  const threshold = record.threshold;
  if (
    typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens <= 0 ||
    typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1 ||
    !trim || typeof trim !== "object" || Array.isArray(trim) ||
    typeof trim.initialBudget !== "number" || !Number.isInteger(trim.initialBudget) || trim.initialBudget < 0 ||
    typeof trim.budgetStep !== "number" || !Number.isInteger(trim.budgetStep) || trim.budgetStep <= 0
  ) {
    throw new ClassifierError("invalid_manifest", "classifier manifest has invalid maxTokens, threshold, or trim");
  }
  const id = typeof record.id === "string" && record.id ? record.id : "local";
  return {
    id,
    maxTokens,
    threshold,
    trim: { initialBudget: trim.initialBudget, budgetStep: trim.budgetStep },
  };
}

export interface LocalClassifier {
  readonly manifest: ClassifierManifest;
  readonly backend: string;
  isReady(): boolean;
  waitReady(timeoutMs?: number): Promise<void>;
  count(text: string): Promise<number>;
  classify(text: string): Promise<number>;
  close(): Promise<void>;
}

export interface StartLocalClassifierOptions {
  directory: string;
  manifest: ClassifierManifest;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  spawnPiped?: PipedSpawn;
  requestTimeoutMs?: number;
  debug?: (line: string) => void;
}

interface HelperRequest {
  id: number;
  op: "count" | "classify";
  text: string;
  resolve: (value: number) => void;
  reject: (error: Error) => void;
}

class ClassifierProcess implements LocalClassifier {
  private state: "starting" | "ready" | "failed" | "closed" = "starting";
  private backendName = "";
  private active: HelperRequest | null = null;
  private queue: HelperRequest[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextId = 1;
  private scriptDir = "";
  private scriptPath = "";
  private child: ChildProcess | null = null;
  private stderrTail = "";
  private failure: Error | null = null;
  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;

  constructor(
    readonly manifest: ClassifierManifest,
    private readonly options: StartLocalClassifierOptions,
  ) {
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.readyPromise.catch(() => undefined);
  }

  get backend(): string {
    return this.backendName;
  }

  isReady(): boolean {
    return this.state === "ready";
  }

  async start(): Promise<void> {
    this.scriptDir = await fs.mkdtemp(path.join(os.tmpdir(), "zro-classifier-"));
    this.scriptPath = path.join(this.scriptDir, "runner.py");
    await fs.writeFile(this.scriptPath, CLASSIFIER_RUNNER_SOURCE, { mode: 0o700 });
    const python = this.options.env.ZRO_CLASSIFIER_PYTHON ||
      (this.options.platform === "win32" ? "python" : "python3");
    const spawnPiped = this.options.spawnPiped ?? (nodeSpawn as unknown as PipedSpawn);
    let child: ChildProcess;
    try {
      child = spawnPiped(python, [this.scriptPath, this.options.directory], {
        env: {
          ...process.env,
          ...this.options.env,
          PYTHONUNBUFFERED: "1",
          PYTHONIOENCODING: "utf-8",
        },
        cwd: this.options.directory,
      });
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      await this.close();
      throw error;
    }
    this.child = child;
    const stdout = child.stdout;
    const stderr = child.stderr;
    if (!stdout || !stderr || !child.stdin) {
      this.fail(new Error("classifier process has no stdio pipes"));
      return;
    }
    createInterface({ input: stdout }).on("line", (line) => this.onLine(line));
    stderr.setEncoding("utf8");
    stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) this.options.debug?.(`classifier: ${line.trim()}`);
      }
    });
    // A helper that dies mid-write surfaces as EPIPE here; unhandled, it would take down zro and
    // the Claude Code session with it.
    child.stdin.on("error", (error) => this.fail(error));
    child.once("error", (error) => this.fail(error));
    child.once("exit", (code, signal) => {
      if (this.state === "ready" || this.state === "starting") {
        const detail = this.stderrTail.trim();
        this.fail(new Error(`classifier exited (${code ?? signal ?? "unknown"})${detail ? `: ${detail}` : ""}`));
      }
    });
  }

  waitReady(timeoutMs = 90_000): Promise<void> {
    if (this.state === "ready") return Promise.resolve();
    if (this.state === "failed" || this.state === "closed") {
      return Promise.reject(
        this.failure ?? new ClassifierError("unavailable", "classifier is not available"),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new ClassifierError("timeout", "classifier did not become ready"));
      }, timeoutMs);
      timer.unref?.();
      this.readyPromise.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  count(text: string): Promise<number> {
    return this.request("count", text);
  }

  classify(text: string): Promise<number> {
    return this.request("classify", text);
  }

  async close(): Promise<void> {
    if (this.state === "closed") return;
    this.state = "closed";
    const error = new ClassifierError("closed", "classifier closed");
    this.rejectReady(error);
    this.rejectRequests(error);
    try {
      this.child?.stdin?.end();
    } catch {
      // The process may already be gone.
    }
    try {
      this.child?.kill();
    } catch {
      // The process may already be gone.
    }
    if (this.scriptDir) await fs.rm(this.scriptDir, { recursive: true, force: true }).catch(() => undefined);
  }

  private request(op: "count" | "classify", text: string): Promise<number> {
    if (this.state !== "ready") {
      return Promise.reject(new ClassifierError("not_ready", "classifier is not ready"));
    }
    return new Promise<number>((resolve, reject) => {
      this.queue.push({ id: this.nextId, op, text, resolve, reject });
      this.nextId += 1;
      this.startNext();
    });
  }

  /** The helper runs one request at a time, so a request's countdown starts when it is sent, not when it is queued. */
  private startNext(): void {
    if (this.active || this.state !== "ready") return;
    const request = this.queue.shift();
    if (!request) return;
    this.active = request;
    const { id, op, text } = request;
    this.startTimer(() => {
      request.reject(new ClassifierError("timeout", "classifier request timed out"));
      // The helper is still working on it. If it does not come back, stop using it: queued calls
      // would otherwise wait forever.
      this.startTimer(() => {
        this.fail(new ClassifierError("timeout", "classifier stopped responding"));
        this.child?.kill();
      });
    });
    this.child!.stdin!.write(`${JSON.stringify({ id, op, text })}\n`);
  }

  private startTimer(onTimeout: () => void): void {
    this.timer = setTimeout(onTimeout, this.options.requestTimeoutMs ?? 30_000);
    this.timer.unref?.();
  }

  private rejectRequests(error: Error): void {
    clearTimeout(this.timer);
    this.active?.reject(error);
    for (const request of this.queue) request.reject(error);
    this.active = null;
    this.queue = [];
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.options.debug?.(`classifier protocol error: ${line.slice(0, 200)}`);
      return;
    }
    if (message.type === "ready") {
      if (this.state !== "starting") return;
      this.backendName = typeof message.backend === "string" ? message.backend : "unknown";
      this.state = "ready";
      this.resolveReady();
      return;
    }
    if (message.type === "error") {
      this.fail(new Error(typeof message.error === "string" ? message.error : "classifier failed to start"));
      return;
    }
    const request = this.active;
    if (!request || message.id !== request.id) return;
    clearTimeout(this.timer);
    this.active = null;
    this.startNext();
    if (message.ok === true) {
      const value = typeof message.tokens === "number"
        ? message.tokens
        : typeof message.prob === "number"
          ? message.prob
          : Number.NaN;
      if (Number.isNaN(value)) request.reject(new ClassifierError("error", "classifier returned no value"));
      else request.resolve(value);
      return;
    }
    const code = typeof message.error === "string" ? message.error : "error";
    request.reject(new ClassifierError(code, code));
  }

  private fail(error: Error): void {
    if (this.state === "failed" || this.state === "closed") return;
    this.state = "failed";
    this.failure = error instanceof ClassifierError ? error : new ClassifierError("unavailable", error.message);
    this.rejectReady(this.failure);
    this.rejectRequests(error instanceof ClassifierError ? error : new ClassifierError("error", error.message));
  }
}

export async function startLocalClassifier(
  options: StartLocalClassifierOptions,
): Promise<LocalClassifier> {
  const classifier = new ClassifierProcess(options.manifest, options);
  await classifier.start();
  return classifier;
}
