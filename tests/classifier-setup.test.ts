import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  ClassifierSetupError,
  prepareLocalJudge,
  resolveClassifierPlatform,
} from "../src/classifier-setup.js";
import type { PipedSpawn } from "../src/types.js";

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
}

function fakeRuntimeSpawn(exitCode: (args: string[]) => number = () => 0): { spawnPiped: PipedSpawn; calls: string[][] } {
  const calls: string[][] = [];
  const spawnPiped: PipedSpawn = ((command: string, args: string[]) => {
    calls.push([command, ...args]);
    const child = new FakeChild();
    void (async () => {
      try {
        if (command === "tar") {
          const extractDir = args[args.indexOf("-C") + 1]!;
          await fs.mkdir(path.join(extractDir, "uv-package"), { recursive: true });
          await fs.writeFile(path.join(extractDir, "uv-package", "uv"), "fake-uv");
        } else if (command.endsWith("uv")) {
          const runtimeDir = path.dirname(path.dirname(command));
          await fs.mkdir(path.join(runtimeDir, "venv", "bin"), { recursive: true });
          await fs.writeFile(path.join(runtimeDir, "venv", "bin", "python"), "fake-python");
        }
        child.emit("exit", exitCode(args), null);
      } catch (error) {
        child.emit("error", error);
      }
    })();
    return child as unknown as ChildProcess;
  }) as PipedSpawn;
  return { spawnPiped, calls };
}

const MANIFEST_FILE = Buffer.from('{"id":"test","maxTokens":8192,"threshold":0.5,"trim":{"initialBudget":24000,"budgetStep":512}}');
const WEIGHTS_FILE = Buffer.from("fake-model-weights");
const UV_FILE = Buffer.from("fake-uv-archive");

function grantResponse(overrides: Record<string, unknown> = {}) {
  return {
    version: "v6-test",
    platform: "darwin-arm64",
    runtime: {
      id: "coreml-test",
      python: "3.12",
      packages: ["coremltools==9.0"],
      uv: {
        urls: {
          "darwin-arm64": {
            url: "https://github.com/astral-sh/uv/releases/download/v1/uv-aarch64-apple-darwin.tar.gz",
            sha256: sha256(UV_FILE),
          },
        },
      },
    },
    files: [
      { path: "manifest.json", size: MANIFEST_FILE.length, sha256: sha256(MANIFEST_FILE) },
      { path: "model/weights.bin", size: WEIGHTS_FILE.length, sha256: sha256(WEIGHTS_FILE) },
    ],
    ...overrides,
  };
}

describe("local judge platform detection", () => {
  it("accepts Apple Silicon on macOS 15+ and rejects older macOS", async () => {
    const base = { platform: "darwin" as const, arch: "arm64", env: {} };
    expect(await resolveClassifierPlatform({ ...base, systemVersion: "15.0" })).toBe("darwin-arm64");
    expect(await resolveClassifierPlatform({ ...base, systemVersion: "14.7" })).toBeNull();
  });

  it("requires nvidia-smi for NVIDIA CUDA platforms", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-nvidia-"));
    expect(await resolveClassifierPlatform({ platform: "linux", arch: "x64", env: { PATH: home } })).toBeNull();
    await fs.mkdir(path.join(home, "bin"));
    const bin = path.join(home, "bin");
    await fs.writeFile(path.join(bin, "nvidia-smi"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await resolveClassifierPlatform({ platform: "linux", arch: "x64", env: { PATH: bin } }))
      .toBe("linux-x64-cuda");
  });
});

describe("local judge first-run setup", () => {
  async function setupWorld(options: { paid?: boolean; files?: Record<string, Buffer>; onFetch?: (url: string) => void } = {}) {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-judge-setup-"));
    const files = options.files ?? {
      "manifest.json": MANIFEST_FILE,
      "model/weights.bin": WEIGHTS_FILE,
    };
    const grant = grantResponse();
    grant.files = grant.files.map((file) => ({
      ...file,
      size: files[file.path]?.length ?? file.size,
      sha256: files[file.path] ? sha256(files[file.path]!) : file.sha256,
    }));
    const fetched: string[] = [];
    const fetch = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push(url);
      options.onFetch?.(url);
      if (url.includes("/api/cli/classifier?")) {
        if (options.paid === false) {
          return Response.json(
            { error: "Local judge is available on paid plans.", code: "paid_plan_required" },
            { status: 403 },
          );
        }
        return Response.json(grant);
      }
      if (url.includes("/api/cli/classifier/file?")) {
        const filePath = new URL(url).searchParams.get("path")!;
        const body = files[filePath];
        return body ? new Response(new Uint8Array(body), { status: 200 }) : new Response("no", { status: 404 });
      }
      if (url === grant.runtime.uv.urls["darwin-arm64"]!.url) {
        return new Response(new Uint8Array(UV_FILE), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    };
    return { home, fetch, fetched, grant };
  }

  const platformInfo = (env: NodeJS.ProcessEnv) => ({
    platform: "darwin" as const,
    arch: "arm64",
    systemVersion: "15.0",
    env,
  });

  it("downloads verified files and installs the runtime with progress, then reuses the cache", async () => {
    const world = await setupWorld();
    const runtime = fakeRuntimeSpawn();
    const progress: string[] = [];
    const prepared = await prepareLocalJudge({
      root: "https://control.test",
      apiKey: "sk-paid",
      platformInfo: platformInfo({}),
      env: {},
      homeDir: world.home,
      fetch: world.fetch,
      spawnPiped: runtime.spawnPiped,
      onProgress: (line) => progress.push(line),
    });

    const versionDir = path.join(world.home, ".cache", "zro", "classifier", "v6-test");
    expect(prepared.directory).toBe(versionDir);
    expect(await fs.readFile(path.join(versionDir, "model", "weights.bin"))).toEqual(WEIGHTS_FILE);
    expect(await fs.access(path.join(versionDir, ".complete"))).toBeUndefined();
    expect(prepared.python).toBe(
      path.join(world.home, ".cache", "zro", "classifier", "runtime", "coreml-test-darwin-arm64", "venv", "bin", "python"),
    );
    expect(progress.some((line) => line.includes("downloading model v6-test"))).toBe(true);
    expect(progress.some((line) => line.includes("installing runtime"))).toBe(true);
    expect(runtime.calls.some((call) => call[0] === "tar")).toBe(true);
    expect(runtime.calls.find((call) => call[1] === "venv")).toContain("only-managed");
    const install = runtime.calls.find((call) => call[1] === "pip" && call[2] === "install");
    expect(install).toContain("coremltools==9.0");
    expect(install).toContain("--no-deps");
    expect(world.fetched.every((url) => !url.includes("hf-secret"))).toBe(true);

    const secondFetch: string[] = [];
    let spawnCalls = 0;
    const preparedAgain = await prepareLocalJudge({
      root: "https://control.test",
      apiKey: "sk-paid",
      platformInfo: platformInfo({}),
      env: {},
      homeDir: world.home,
      fetch: async (input) => {
        const url = String(input instanceof Request ? input.url : input);
        secondFetch.push(url);
        if (url.includes("/api/cli/classifier?")) return Response.json(world.grant);
        return new Response("unexpected", { status: 500 });
      },
      spawnPiped: (() => {
        spawnCalls += 1;
        return new FakeChild() as unknown as ChildProcess;
      }) as PipedSpawn,
    });
    expect(preparedAgain.directory).toBe(versionDir);
    expect(preparedAgain.python).toBe(prepared.python);
    expect(secondFetch.some((url) => url.includes("/file?"))).toBe(false);
    expect(spawnCalls).toBe(0);
  });

  it.each([
    ["a parent-directory version", { version: ".." }],
    ["a current-directory version", { version: "." }],
    ["a version that is the runtime directory", { version: "Runtime" }],
    ["a package that is a command option", { runtime: { packages: ["--index-url=https://evil.test"] } }],
    ["a package without a version", { runtime: { packages: ["coremltools==9.0", "numpy"] } }],
    ["a package with a version range", { runtime: { packages: ["numpy>=2.5"] } }],
    ["a package with a wildcard version", { runtime: { packages: ["numpy==2.*"] } }],
    ["a package from a URL", { runtime: { packages: ["numpy @ https://evil.test/numpy.whl"] } }],
    ["a Python version that is a command option", { runtime: { python: "--no-config" } }],
  ])("rejects %s without touching the cache", async (_name, change: { version?: string; runtime?: object }) => {
    const world = await setupWorld();
    const kept = [
      path.join(world.home, ".cache", "zro", "claude", "settings.json"),
      path.join(world.home, ".cache", "zro", "classifier", "runtime", "installed"),
    ];
    for (const file of kept) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "keep");
    }
    Object.assign(world.grant, change, { runtime: { ...world.grant.runtime, ...change.runtime } });
    await expect(prepareLocalJudge({
      root: "https://control.test",
      apiKey: "sk-paid",
      platformInfo: platformInfo({}),
      env: {},
      homeDir: world.home,
      fetch: world.fetch,
      spawnPiped: fakeRuntimeSpawn().spawnPiped,
    })).rejects.toMatchObject({ code: "invalid_grant" });
    for (const file of kept) expect(await fs.readFile(file, "utf8")).toBe("keep");
  });

  it("leaves another process's running install alone and recovers from a dead one", async () => {
    const world = await setupWorld();
    const baseDir = path.join(world.home, ".cache", "zro", "classifier");
    const lock = path.join(baseDir, "runtime", "coreml-test-darwin-arm64.lock");
    const deadPid = 999_999_999;
    const abandoned = path.join(baseDir, `.download-v5-${deadPid}-1`);
    const active = path.join(baseDir, `.download-v5-${process.pid}-1`);
    for (const directory of [abandoned, active, path.dirname(lock)]) await fs.mkdir(directory, { recursive: true });
    const runtime = fakeRuntimeSpawn();
    const prepare = () => prepareLocalJudge({
      root: "https://control.test",
      apiKey: "sk-paid",
      platformInfo: platformInfo({}),
      env: {},
      homeDir: world.home,
      fetch: world.fetch,
      spawnPiped: runtime.spawnPiped,
    });

    await fs.writeFile(lock, String(process.pid));
    await expect(prepare()).rejects.toMatchObject({ code: "setup_in_progress" });
    expect(runtime.calls).toEqual([]);
    expect(await fs.readFile(lock, "utf8")).toBe(String(process.pid));
    await expect(fs.access(abandoned)).rejects.toThrow();
    await fs.access(active);

    await fs.writeFile(lock, String(deadPid));
    const prepared = await prepare();
    expect(await fs.readFile(prepared.python!, "utf8")).toBe("fake-python");
    await expect(fs.access(lock)).rejects.toThrow();
  });

  it("does not keep a runtime whose package list is missing a dependency", async () => {
    const world = await setupWorld();
    await expect(prepareLocalJudge({
      root: "https://control.test",
      apiKey: "sk-paid",
      platformInfo: platformInfo({}),
      env: {},
      homeDir: world.home,
      fetch: world.fetch,
      spawnPiped: fakeRuntimeSpawn((args) => (args[1] === "check" ? 1 : 0)).spawnPiped,
    })).rejects.toMatchObject({ code: "runtime_install_failed" });
    const runtimes = path.join(world.home, ".cache", "zro", "classifier", "runtime");
    expect(await fs.readdir(runtimes)).toEqual([]);
  });

  it("replaces the old model when a new version is released, but only once the new one is in place", async () => {
    const world = await setupWorld();
    const baseDir = path.join(world.home, ".cache", "zro", "classifier");
    const runtime = fakeRuntimeSpawn();
    const prepare = () => prepareLocalJudge({
      root: "https://control.test",
      apiKey: "sk-paid",
      platformInfo: platformInfo({}),
      env: {},
      homeDir: world.home,
      fetch: world.fetch,
      spawnPiped: runtime.spawnPiped,
    });
    const installed = async () => (await fs.readdir(baseDir)).sort();
    await prepare();
    expect(await installed()).toEqual(["runtime", "v6-test"]);

    world.grant.version = "v7-test";
    const weights = world.grant.files[1]!;
    const goodSha = weights.sha256;
    weights.sha256 = "0".repeat(64);
    await expect(prepare()).rejects.toMatchObject({ code: "checksum_mismatch" });
    expect(await installed()).toEqual(["runtime", "v6-test"]);

    weights.sha256 = goodSha;
    const { directory, python } = await prepare();
    expect(directory).toBe(path.join(baseDir, "v7-test"));
    expect(await installed()).toEqual(["runtime", "v7-test"]);
    await fs.access(python!);
  });

  it("skips runtime installation when an explicit Python is configured", async () => {
    const world = await setupWorld();
    const prepared = await prepareLocalJudge({
      root: "https://control.test",
      apiKey: "sk-paid",
      platformInfo: platformInfo({}),
      env: { ZRO_CLASSIFIER_PYTHON: "/custom/python" },
      homeDir: world.home,
      fetch: world.fetch,
      spawnPiped: (() => {
        throw new Error("should not spawn");
      }) as PipedSpawn,
    });
    expect(prepared.python).toBeUndefined();
    expect(world.fetched.some((url) => url.endsWith(".tar.gz"))).toBe(false);
  });

  it("reports paid-plan denial and rejects a corrupt download", async () => {
    const free = await setupWorld({ paid: false });
    await expect(prepareLocalJudge({
      root: "https://control.test",
      apiKey: "sk-free",
      platformInfo: platformInfo({}),
      env: {},
      homeDir: free.home,
      fetch: free.fetch,
    })).rejects.toMatchObject({ code: "paid_plan_required" });

    const corrupt = await setupWorld({ files: { "manifest.json": MANIFEST_FILE, "model/weights.bin": Buffer.from("tampered") } });
    corrupt.grant.files[1]!.sha256 = sha256(WEIGHTS_FILE);
    corrupt.grant.files[1]!.size = WEIGHTS_FILE.length;
    await expect(prepareLocalJudge({
      root: "https://control.test",
      apiKey: "sk-paid",
      platformInfo: platformInfo({}),
      env: { ZRO_CLASSIFIER_PYTHON: "/custom/python" },
      homeDir: corrupt.home,
      fetch: corrupt.fetch,
    })).rejects.toBeInstanceOf(ClassifierSetupError);
    await expect(fs.access(path.join(corrupt.home, ".cache", "zro", "classifier", "v6-test")))
      .rejects.toThrow();
  });
});
