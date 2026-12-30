import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClassifierError,
  loadClassifierManifest,
  startLocalClassifier,
} from "../src/classifier.js";
import type { PipedSpawn } from "../src/types.js";

const VALID_MANIFEST = {
  id: "mimic-test",
  maxTokens: 8192,
  threshold: 0.5,
  trim: { initialBudget: 24000, budgetStep: 512 },
};

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    this.emit("exit", null, "SIGTERM");
    return true;
  }
}

async function manifestDir(overrides: Record<string, unknown> = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zro-classifier-test-"));
  await fs.writeFile(
    path.join(dir, "manifest.json"),
    JSON.stringify({ ...VALID_MANIFEST, ...overrides }),
  );
  return dir;
}

function spawning(handler: (child: FakeChild, args: string[]) => void): {
  spawn: PipedSpawn;
  children: FakeChild[];
  calls: Array<{ command: string; args: string[] }>;
} {
  const children: FakeChild[] = [];
  const calls: Array<{ command: string; args: string[] }> = [];
  const spawn: PipedSpawn = ((command: string, args: string[]) => {
    const child = new FakeChild();
    children.push(child);
    calls.push({ command, args });
    setImmediate(() => handler(child, args));
    return child as unknown as ChildProcess;
  }) as PipedSpawn;
  return { spawn, children, calls };
}

describe("local classifier manifest", () => {
  it("loads a valid manifest and rejects missing or invalid fields", async () => {
    const dir = await manifestDir();
    expect(await loadClassifierManifest(dir)).toEqual(VALID_MANIFEST);

    await expect(loadClassifierManifest(path.join(dir, "missing"))).rejects.toBeInstanceOf(ClassifierError);
    for (const bad of [
      { maxTokens: 0 },
      { threshold: 2 },
      { trim: { initialBudget: 24000, budgetStep: 0 } },
      { trim: undefined },
    ]) {
      const badDir = await manifestDir(bad);
      await expect(loadClassifierManifest(badDir)).rejects.toMatchObject({ code: "invalid_manifest" });
    }
  });
});

describe("local classifier process", () => {
  it("exchanges count and classify requests over NDJSON and reports errors", async () => {
    let wroteCount = false;
    let wroteClassify = false;
    let counter = 0;
    const { spawn, children, calls } = spawning((child) => {
      child.stdout.write(`${JSON.stringify({ type: "ready", backend: "coreml" })}\n`);
      let buffer = "";
      child.stdin.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const request = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
          buffer = buffer.slice(newline + 1);
          if (request.op === "count") {
            wroteCount = true;
            counter += 1;
            child.stdout.write(`${JSON.stringify({ id: request.id, ok: true, tokens: 10 + counter })}\n`);
          } else if (request.op === "classify") {
            wroteClassify = true;
            const text = String(request.text);
            if (text.includes("too-long")) {
              child.stdout.write(`${JSON.stringify({ id: request.id, ok: false, error: "input_too_long" })}\n`);
            } else {
              child.stdout.write(`${JSON.stringify({ id: request.id, ok: true, prob: 0.75 })}\n`);
            }
          }
          newline = buffer.indexOf("\n");
        }
      });
    });
    const dir = await manifestDir();
    const manifest = await loadClassifierManifest(dir);
    const classifier = await startLocalClassifier({
      directory: dir,
      manifest,
      env: { ZRO_CLASSIFIER_PYTHON: "fake-python" },
      platform: "linux",
      spawnPiped: spawn,
      requestTimeoutMs: 500,
    });
    await classifier.waitReady(500);
    expect(classifier.isReady()).toBe(true);
    expect(classifier.backend).toBe("coreml");
    expect(calls[0]!.command).toBe("fake-python");
    expect(await classifier.count("hello")).toBe(11);
    expect(await classifier.classify("text")).toBe(0.75);
    await expect(classifier.classify("too-long")).rejects.toMatchObject({ code: "input_too_long" });
    expect(wroteCount).toBe(true);
    expect(wroteClassify).toBe(true);
    const script = await fs.readFile(calls[0]!.args[0]!, "utf8");
    expect(script).toContain("def main()");
    await classifier.close();
    expect(children[0]!.killed).toBe(true);
    expect(classifier.isReady()).toBe(false);
    await expect(fs.access(calls[0]!.args[0]!)).rejects.toThrow();
  });

  it("fails waiting for ready when the helper reports no backend", async () => {
    const { spawn, children } = spawning((child) => {
      child.stdout.write(`${JSON.stringify({ type: "error", error: "coreml: no_gpu" })}\n`);
      child.emit("exit", 1, null);
    });
    const dir = await manifestDir();
    const classifier = await startLocalClassifier({
      directory: dir,
      manifest: await loadClassifierManifest(dir),
      env: {},
      platform: "darwin",
      spawnPiped: spawn,
      requestTimeoutMs: 500,
    });
    await expect(classifier.waitReady(500)).rejects.toThrow("no_gpu");
    expect(classifier.isReady()).toBe(false);
    await classifier.close();
    expect(children[0]!.killed).toBe(true);
  });

  it("fails pending requests instead of crashing when the helper's stdin breaks", async () => {
    const { spawn, children } = spawning((child) => {
      child.stdout.write(`${JSON.stringify({ type: "ready", backend: "coreml" })}\n`);
    });
    const dir = await manifestDir();
    const classifier = await startLocalClassifier({
      directory: dir,
      manifest: await loadClassifierManifest(dir),
      env: {},
      platform: "linux",
      spawnPiped: spawn,
    });
    await classifier.waitReady(500);
    const pending = classifier.classify("prompt");
    children[0]!.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await expect(pending).rejects.toMatchObject({ code: "error" });
    expect(classifier.isReady()).toBe(false);
    await classifier.close();
  });

  describe("with several requests at once", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    async function readyHelper() {
      const { spawn, children } = spawning((child) => {
        child.stdout.write(`${JSON.stringify({ type: "ready", backend: "coreml" })}\n`);
      });
      const dir = await manifestDir();
      const classifier = await startLocalClassifier({
        directory: dir,
        manifest: await loadClassifierManifest(dir),
        env: {},
        platform: "linux",
        spawnPiped: spawn,
      });
      await classifier.waitReady();
      const child = children[0]!;
      const sent = () => String(child.stdin.read() ?? "").split("\n").filter(Boolean)
        .map((line) => (JSON.parse(line) as { id: number; text: string }));
      const answer = (id: number) => child.stdout.write(`${JSON.stringify({ id, ok: true, prob: 0.25 })}\n`);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      return { classifier, child, sent, answer };
    }

    it("starts a request's countdown when the helper gets to it, not while it is queued", async () => {
      const { classifier, sent, answer } = await readyHelper();
      const requests = ["a", "b", "c"].map((text) => classifier.classify(text));
      for (const [index, text] of ["a", "b", "c"].entries()) {
        const [request, ...others] = sent();
        expect(request).toMatchObject({ text });
        expect(others).toEqual([]);
        vi.advanceTimersByTime(29_000);
        answer(request!.id);
        expect(await requests[index]).toBe(0.25);
      }
      await classifier.close();
    });

    it("keeps serving the queue after a slow request finally finishes", async () => {
      const { classifier, sent, answer } = await readyHelper();
      const slow = classifier.classify("slow");
      const next = classifier.classify("next");
      const slowId = sent()[0]!.id;
      vi.advanceTimersByTime(30_000);
      await expect(slow).rejects.toMatchObject({ code: "timeout" });
      expect(sent()).toEqual([]);
      answer(slowId);
      await new Promise((resolve) => setImmediate(resolve));
      answer(sent()[0]!.id);
      expect(await next).toBe(0.25);
      expect(classifier.isReady()).toBe(true);
      await classifier.close();
    });

    it("stops using a helper that never comes back", async () => {
      const { classifier, child } = await readyHelper();
      const outcomes = Promise.allSettled([classifier.classify("stuck"), classifier.classify("queued")]);
      vi.advanceTimersByTime(60_000);
      for (const outcome of await outcomes) {
        expect(outcome).toMatchObject({ status: "rejected", reason: { code: "timeout" } });
      }
      expect(classifier.isReady()).toBe(false);
      expect(child.killed).toBe(true);
      await classifier.close();
    });
  });

  it("times out readiness and pending requests", async () => {
    const { spawn } = spawning(() => {
      // Never answers.
    });
    const dir = await manifestDir();
    const classifier = await startLocalClassifier({
      directory: dir,
      manifest: await loadClassifierManifest(dir),
      env: {},
      platform: "linux",
      spawnPiped: spawn,
      requestTimeoutMs: 20,
    });
    await expect(classifier.waitReady(20)).rejects.toMatchObject({ code: "timeout" });
    await classifier.close();

    const second = spawning((child) => {
      child.stdout.write(`${JSON.stringify({ type: "ready", backend: "cuda" })}\n`);
      // Ignore requests.
    });
    const ready = await startLocalClassifier({
      directory: dir,
      manifest: await loadClassifierManifest(dir),
      env: {},
      platform: "linux",
      spawnPiped: second.spawn,
      requestTimeoutMs: 20,
    });
    await ready.waitReady(100);
    await expect(ready.classify("hi")).rejects.toMatchObject({ code: "timeout" });
    await ready.close();
  });
});
