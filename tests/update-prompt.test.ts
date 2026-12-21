import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/run.js";
import { readUpdateState, writeUpdateState } from "../src/update-check.js";
import type { SpawnOptions, SpawnProcess } from "../src/engine/types.js";
import { TEST_CATALOG_RESPONSE } from "./fixtures.js";

const NEW_BINARY = "new-zro-binary";
const DOWN = "\u001b[B";

interface Harness {
  home: string;
  execPath: string;
  stdin: PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode(mode: boolean): void };
  stdout: PassThrough & { isTTY: boolean };
  stderr: PassThrough;
  spawns: Array<{ command: string; args: string[] }>;
  env: NodeJS.ProcessEnv;
  binaryAvailable: boolean;
}

async function harness(): Promise<Harness> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-update-prompt-"));
  const bin = path.join(home, "bin");
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, "codex"), "#!/bin/sh\n", { mode: 0o755 });
  const execPath = path.join(home, "zro");
  await fs.writeFile(execPath, "old-zro-binary", { mode: 0o755 });
  const stdin = new PassThrough() as Harness["stdin"];
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = (mode) => { stdin.isRaw = mode; };
  const stdout = new PassThrough() as Harness["stdout"];
  stdout.isTTY = true;
  return {
    home,
    execPath,
    stdin,
    stdout,
    stderr: new PassThrough(),
    spawns: [],
    env: { ZRO_API_KEY: "sk-test", PATH: bin, ZRO_UPDATE_BASE: "https://updates.example" },
    binaryAvailable: true,
  };
}

function runWith(h: Harness, argv: string[]) {
  return run(argv, {
    stdin: h.stdin,
    stdout: h.stdout,
    stderr: h.stderr,
    homeDir: h.home,
    cwd: h.home,
    env: h.env,
    platform: "linux",
    execPath: h.execPath,
    fetch: async (input) => {
      const url = String(input);
      if (url === "https://updates.example/manifest.json") {
        return Response.json({
          version: "0.6.0",
          platforms: {
            "linux-x64": {
              checksum: createHash("sha256").update(NEW_BINARY).digest("hex"),
              size: NEW_BINARY.length,
            },
          },
        });
      }
      if (url === "https://updates.example/zro-linux-x64") {
        return h.binaryAvailable ? new Response(NEW_BINARY) : new Response("gone", { status: 404 });
      }
      if (url.endsWith("/api/cli/models")) return Response.json(TEST_CATALOG_RESPONSE);
      return Response.json({ data: [] });
    },
    spawn: ((command: string, args: string[], _options: SpawnOptions) => {
      h.spawns.push({ command, args });
      const child = new EventEmitter() as ChildProcess;
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    }) as SpawnProcess,
  });
}

function press(h: Harness, keys: string): void {
  setImmediate(() => h.stdin.write(keys));
}

async function text(stream: PassThrough): Promise<string> {
  stream.end();
  let output = "";
  for await (const chunk of stream) output += chunk.toString();
  return output;
}

async function seedCache(h: Harness, state: Record<string, string> = {}): Promise<void> {
  await writeUpdateState(
    { homeDir: h.home, env: h.env },
    { lastCheckedAt: new Date().toISOString(), latestVersion: "0.6.0", ...state },
  );
}

describe("update prompt for the release binary", () => {
  beforeEach(() => {
    vi.stubGlobal("__ZRO_VERSION__", "0.5.0");
    vi.stubGlobal("__ZRO_PLATFORM__", "linux-x64");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("updates and re-runs the same command on the new binary", async () => {
    const h = await harness();
    await seedCache(h);

    const result = runWith(h, ["codex", "-m", "glm-5.3"]);
    press(h, "\r");

    expect(await result).toBe(0);
    expect(await fs.readFile(h.execPath, "utf8")).toBe(NEW_BINARY);
    expect(h.spawns).toEqual([{ command: h.execPath, args: ["codex", "-m", "glm-5.3"] }]);
    const output = await text(h.stdout);
    expect(output).toContain("zro 0.6.0 is available (you have 0.5.0).");
    expect(output).toContain("Updated zro from 0.5.0 to 0.6.0.");
  });

  it("snoozes for a day on Not now and continues the launch", async () => {
    const h = await harness();
    await seedCache(h);

    const result = runWith(h, ["codex", "-m", "glm-5.3"]);
    press(h, `${DOWN}\r`);

    expect(await result).toBe(0);
    expect(h.spawns.map((spawn) => spawn.command)).toEqual(["codex"]);
    expect(await fs.readFile(h.execPath, "utf8")).toBe("old-zro-binary");
    const state = await readUpdateState({ homeDir: h.home, env: h.env });
    expect(Date.parse(state.snoozedUntil!)).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
    expect(state.skippedVersion).toBeUndefined();
  });

  it("treats cancelling the prompt as Not now", async () => {
    const h = await harness();
    await seedCache(h);

    const result = runWith(h, ["codex", "-m", "glm-5.3"]);
    press(h, "q");

    expect(await result).toBe(0);
    expect(h.spawns.map((spawn) => spawn.command)).toEqual(["codex"]);
    expect((await readUpdateState({ homeDir: h.home, env: h.env })).snoozedUntil).toBeDefined();
  });

  it("remembers a skipped version and stops offering it", async () => {
    const h = await harness();
    await seedCache(h);

    const first = runWith(h, ["codex", "-m", "glm-5.3"]);
    press(h, `${DOWN}${DOWN}\r`);
    expect(await first).toBe(0);
    expect((await readUpdateState({ homeDir: h.home, env: h.env })).skippedVersion).toBe("0.6.0");

    const again = await harness();
    again.home = h.home;
    again.env = h.env;
    expect(await runWith(again, ["codex", "-m", "glm-5.3"])).toBe(0);
    expect(await text(again.stdout)).not.toContain("is available");
    expect(again.spawns.map((spawn) => spawn.command)).toEqual(["codex"]);
  });

  it("keeps the background check's result when the user answers the prompt afterwards", async () => {
    const h = await harness();
    const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await seedCache(h, { lastCheckedAt: stale, latestVersion: "0.5.9" });

    const result = runWith(h, ["codex", "-m", "glm-5.3"]);
    setTimeout(() => h.stdin.write(`${DOWN}${DOWN}\r`), 50);

    expect(await result).toBe(0);
    const state = await readUpdateState({ homeDir: h.home, env: h.env });
    expect(state.skippedVersion).toBe("0.5.9");
    expect(state.latestVersion).toBe("0.6.0");
    expect(Date.parse(state.lastCheckedAt!)).toBeGreaterThan(Date.parse(stale));
  });

  it("forgets a skipped version once zro has moved past it", async () => {
    vi.stubGlobal("__ZRO_VERSION__", "0.6.0");
    const h = await harness();
    await seedCache(h, { skippedVersion: "0.5.5", snoozedUntil: new Date(Date.now() - 1000).toISOString() });

    expect(await runWith(h, ["codex", "-m", "glm-5.3"])).toBe(0);

    const state = await readUpdateState({ homeDir: h.home, env: h.env });
    expect(state).not.toHaveProperty("skippedVersion");
    expect(state).not.toHaveProperty("snoozedUntil");
    expect(state.latestVersion).toBe("0.6.0");
  });

  it("continues the original launch when the update fails", async () => {
    const h = await harness();
    h.binaryAvailable = false;
    await seedCache(h);

    const result = runWith(h, ["codex", "-m", "glm-5.3"]);
    press(h, "\r");

    expect(await result).toBe(0);
    expect(h.spawns.map((spawn) => spawn.command)).toEqual(["codex"]);
    expect(await fs.readFile(h.execPath, "utf8")).toBe("old-zro-binary");
    expect(await text(h.stderr)).toContain("Continuing with zro 0.5.0.");
  });

  it.each([
    ["ZRO_NO_UPDATE_CHECK is set", ["codex", "-m", "glm-5.3"], { ZRO_NO_UPDATE_CHECK: "1" }],
    ["output is JSON", ["codex", "-m", "glm-5.3", "--dry-run", "--json"], {}],
    ["it is a dry run", ["codex", "-m", "glm-5.3", "--dry-run"], {}],
  ])("does not prompt when %s", async (_name, argv, env) => {
    const h = await harness();
    h.env = { ...h.env, ...env };
    await seedCache(h);

    await runWith(h, argv);

    expect(await text(h.stdout)).not.toContain("is available");
  });
});
